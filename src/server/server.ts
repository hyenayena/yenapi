import {createServer as nodeCreateServer, type IncomingMessage, type Server, type ServerResponse} from 'node:http';
import type {Duplex} from 'node:stream';
import type {Logger, ModuleServer, RequestHandler, ServerStatus, UpgradeHandler} from '../api.js';
import {withTrace} from '../log/index.js';
import {baseUrlOf, BIND, originFor, type ServerConfig} from './config.js';
import {clientAddress, configureProxy, viaHttps} from './proxy.js';

const RETRY_MS = 30_000;
const MAX_UPGRADES = 32;
const SEGMENT = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const OWNER = /^[a-z][a-z0-9-]{0,31}$/;
/** Paths the host serves itself; no module may take them. */
export const HOST_PATHS: readonly string[] = ['/ui'];

export type HostServer = {
	start(): void;
	stop(): void;
	status(): ServerStatus;
	baseUrl(): string;
	/** The host's own endpoints (the ui link). */
	registerHostUpgrade(path: string, handle: UpgradeHandler): () => void;
	/** The server as module `name` sees it: its upgrades only under /<name>. */
	forModule(name: string): ModuleServer;
	upgradePaths(): string[];
};

export type HostServerOptions = {
	config: ServerConfig | {error: string};
	log: Logger;
	retryMs?: number;
	createServer?: (listener: (req: IncomingMessage, res: ServerResponse) => void) => Server;
};

type Upgrade = {owner: string; handle: UpgradeHandler};

const errorCode = (err: unknown): string => (err instanceof Error && typeof (err as NodeJS.ErrnoException).code === 'string' ? (err as NodeJS.ErrnoException).code! : err instanceof Error ? err.constructor.name : 'unknown');

const validPath = (path: string): boolean => typeof path === 'string' && path.startsWith('/') && path.split('/').slice(1).every(s => SEGMENT.test(s)) && path.split('/').length <= 9;

export function createHostServer(options: HostServerOptions): HostServer {
	const {config, log} = options;
	const retryMs = options.retryMs ?? RETRY_MS;
	const make = options.createServer ?? (listener => nodeCreateServer({requestTimeout: 15_000, headersTimeout: 10_000, keepAliveTimeout: 5_000}, listener));
	const upgrades = new Map<string, Upgrade>();
	let requests: {owner: string; handle: RequestHandler} | undefined;
	let server: Server | undefined;
	let timer: NodeJS.Timeout | undefined;
	let warnedBusy = false;
	let state: ServerStatus = 'error' in config ? {state: 'failed', error: config.error} : {state: 'stopped'};
	if (!('error' in config)) configureProxy(config.proxy, config.from);

	const set = (next: ServerStatus): void => void (state = next);

	const addUpgrade = (owner: string, path: string, handle: UpgradeHandler): (() => void) => {
		if (typeof handle !== 'function') throw new Error('Invalid upgrade handler');
		if (upgrades.has(path)) throw new Error(`Upgrade ${path} is already registered`);
		if (upgrades.size >= MAX_UPGRADES) throw new Error(`At most ${MAX_UPGRADES} upgrades can be registered`);
		const stored: Upgrade = {owner, handle};
		upgrades.set(path, stored);
		return () => {
			if (upgrades.get(path) === stored) upgrades.delete(path);
		};
	};

	const onRequest = (req: IncomingMessage, res: ServerResponse): void => {
		const current = requests;
		if (!current) {
			res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': '9', Connection: 'close'}).end('Not found');
			if (!req.complete) req.destroy();
			return;
		}
		void withTrace(async () => {
			try {
				await current.handle(req, res);
			} catch (err) {
				log.warn('request handler failed', {module: current.owner, err});
				if (!res.headersSent) res.writeHead(500, {'Content-Length': '0', Connection: 'close'}).end();
				else res.destroy();
			}
		}, 'new');
	};

	const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
		const target = upgrades.get((req.url ?? '').split('?')[0] ?? '');
		if (!target) {
			socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
			return;
		}
		try {
			withTrace(() => target.handle(req, socket, head), 'new');
		} catch (err) {
			log.warn('upgrade failed', {module: target.owner, err});
			socket.destroy();
		}
	};

	const attempt = (c: ServerConfig): void => {
		timer = undefined;
		const current = make(onRequest);
		server = current;
		current.maxConnections = 64;
		current.maxHeadersCount = 64;
		current.maxRequestsPerSocket = 100;
		current.on('upgrade', onUpgrade);
		current.on('error', (err: NodeJS.ErrnoException) => {
			if (server !== current) return;
			server = undefined;
			current.close();
			if (err.code === 'EADDRINUSE') {
				if (!warnedBusy) log.warn('server port busy', {port: c.port});
				warnedBusy = true;
				set({state: 'busy', port: c.port, since: Date.now()});
				timer = setTimeout(() => attempt(c), retryMs);
				timer.unref();
				return;
			}
			log.warn('server failed', {code: errorCode(err)});
			set({state: 'failed', port: c.port, error: errorCode(err), since: Date.now()});
		});
		current.once('listening', () => {
			current.unref();
			warnedBusy = false;
			set({state: 'running', port: c.port, baseUrl: baseUrlOf(c), since: Date.now()});
			log.info('server listening', {port: c.port});
		});
		try {
			current.listen({port: c.port, host: BIND});
		} catch (err) {
			server = undefined;
			log.warn('server failed', {code: errorCode(err)});
			set({state: 'failed', port: c.port, error: errorCode(err), since: Date.now()});
		}
	};

	const baseUrl = (): string => ('error' in config ? originFor(80) : baseUrlOf(config));

	return {
		start() {
			if ('error' in config) return;
			if (server || timer || state.state === 'starting' || state.state === 'running' || state.state === 'busy') return;
			set({state: 'starting', port: config.port, since: Date.now()});
			attempt(config);
		},
		stop() {
			if (timer) clearTimeout(timer);
			timer = undefined;
			const current = server;
			server = undefined;
			if (current) {
				current.closeAllConnections();
				current.close();
			}
			if (!('error' in config)) set({state: 'stopped'});
		},
		status: () => ({...state}),
		baseUrl,
		registerHostUpgrade(path, handle) {
			if (!HOST_PATHS.includes(path)) throw new Error(`${path} is not a host path`);
			return addUpgrade('host', path, handle);
		},
		forModule(name) {
			if (!OWNER.test(name)) throw new Error('Invalid module name');
			return {
				registerUpgrade(path, handle) {
					if (!validPath(path) || !(path === `/${name}` || path.startsWith(`/${name}/`))) throw new Error(`Invalid upgrade path for ${name}: /${name} or /${name}/<segment…>`);
					if (HOST_PATHS.some(p => path === p || path.startsWith(`${p}/`))) throw new Error(`${path} belongs to the host`);
					return addUpgrade(name, path, handle);
				},
				handleRequests(handle) {
					if (typeof handle !== 'function') throw new Error('Invalid request handler');
					if (requests) throw new Error(`Requests are already served by ${requests.owner}`);
					const stored = {owner: name, handle};
					requests = stored;
					return () => {
						if (requests === stored) requests = undefined;
					};
				},
				status: () => ({...state}),
				baseUrl,
				clientAddress,
				viaHttps,
			};
		},
		upgradePaths: () => [...upgrades.keys()].sort(),
	};
}
