import {lstat, mkdir, rm} from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import type {Command, CommandContext, Logger, ServiceClient, ServiceHandler, StyledBlock} from './api.js';

/**
 * The background service (`--serve`, the container's main process) and the windows talk over one unix socket in
 * /tmp (tmpfs, shared by every process of the container): JSON lines, one request per connection.
 * The folder is 0700 and owned by this user; the chat's Bash sandbox hides it (claude's socketDirs).
 *
 * window -> service: {t:'run', name, args, caller?, confirm} | {t:'reload', args} | {t:'answer', yes} | {t:'cancel'} | {t:'restart'} | {t:'hello'}
 * service -> window: {t:'hello', v, pid} | {t:'print', text} | {t:'styled', blocks} | {t:'ask', question} | {t:'done', error?}
 */
export const SERVICE_PROTOCOL = 1;
export const SERVICE_DOWN = 'ESERVICEDOWN';
const MAX_FRAME = 4 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 1500;
const MAX_ARGS = 256;
const MAX_ARG = 16 * 1024;

export function serviceDir(uid = process.getuid?.() ?? 0, base = '/tmp'): string {
	return path.join(base, `yena-serve-${uid}`);
}

export const serviceSocket = (dir = serviceDir()) => path.join(dir, 'serve.sock');

type Frame = Record<string, unknown> & {t: string};

/** Splits a stream into JSON frames; a frame that is too long or not an object ends the connection. */
function frames(socket: net.Socket, onFrame: (f: Frame) => void): void {
	let buf = '';
	socket.setEncoding('utf8');
	socket.on('data', (chunk: string) => {
		buf += chunk;
		if (buf.length > MAX_FRAME) {
			socket.destroy();
			return;
		}
		let nl: number;
		while ((nl = buf.indexOf('\n')) >= 0) {
			const line = buf.slice(0, nl);
			buf = buf.slice(nl + 1);
			if (line === '') continue;
			let f: unknown;
			try {
				f = JSON.parse(line);
			} catch {
				socket.destroy();
				return;
			}
			if (typeof f !== 'object' || f === null || typeof (f as Frame).t !== 'string') {
				socket.destroy();
				return;
			}
			onFrame(f as Frame);
		}
	});
}

const send = (socket: net.Socket, f: Frame) => {
	if (!socket.destroyed) socket.write(`${JSON.stringify(f)}\n`);
};

/** The private folder for the socket: created 0700, refused when it is a link or someone else's. */
async function privateDir(dir: string): Promise<void> {
	await mkdir(dir, {recursive: true, mode: 0o700});
	const st = await lstat(dir);
	const uid = process.getuid?.();
	if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) {
		throw new Error(`${dir} is not a private folder of this user; remove it and start the service again`);
	}
}

const stringArray = (v: unknown): v is string[] => Array.isArray(v) && v.length <= MAX_ARGS && v.every(a => typeof a === 'string' && a.length <= MAX_ARG);

export type ServiceServer = {close: () => Promise<void>};

/**
 * Listens for the windows. Refuses to start when another service answers on the socket; a stale socket is removed.
 * `restart` is called when a window reloads (its modules may have changed).
 */
export async function startServiceServer(opts: {
	handler: ServiceHandler;
	log: Logger;
	restart: () => void;
	/** `mod reload` sent by a one-shot run: the modules are reloaded here, where they run. */
	reload?: (args: readonly string[], print: (line: string) => void) => Promise<void>;
	dir?: string;
}): Promise<ServiceServer> {
	const dir = opts.dir ?? serviceDir();
	await privateDir(dir);
	const file = serviceSocket(dir);
	if (await probe(file)) throw new Error('another yena service is already running in this container');
	await rm(file, {force: true});
	const server = net.createServer(socket => {
		let running = false;
		let pendingAsk: ((yes: boolean) => void) | undefined;
		const abort = new AbortController();
		socket.on('error', () => {});
		socket.on('close', () => {
			abort.abort();
			pendingAsk?.(false);
		});
		frames(socket, f => {
			switch (f.t) {
				case 'hello':
					return send(socket, {t: 'hello', v: SERVICE_PROTOCOL, pid: process.pid});
				case 'restart':
					opts.log.info('service restart requested');
					send(socket, {t: 'done'});
					return opts.restart();
				case 'reload': {
					if (running || !opts.reload || !stringArray(f.args)) {
						send(socket, {t: 'done', error: {message: opts.reload ? 'invalid request' : 'this service cannot reload modules'}});
						return socket.end();
					}
					running = true;
					opts.reload(f.args, text => send(socket, {t: 'print', text: String(text)})).then(
						() => {
							send(socket, {t: 'done'});
							socket.end();
						},
						(err: unknown) => {
							const e = err as {message?: unknown; kind?: unknown};
							send(socket, {t: 'done', error: {message: typeof e?.message === 'string' ? e.message : String(err), ...(typeof e?.kind === 'string' && {kind: e.kind})}});
							socket.end();
						},
					);
					return;
				}
				case 'answer':
					pendingAsk?.(f.yes === true);
					pendingAsk = undefined;
					return;
				case 'cancel':
					return abort.abort();
				case 'run': {
					if (running || typeof f.name !== 'string' || !stringArray(f.args) || (f.caller !== undefined && typeof f.caller !== 'string')) {
						send(socket, {t: 'done', error: {message: 'invalid request'}});
						return socket.end();
					}
					running = true;
					const io = {
						print: (text: string) => send(socket, {t: 'print', text: String(text)}),
						printStyled: (blocks: readonly StyledBlock[]) => send(socket, {t: 'styled', blocks}),
						...(f.confirm === true && {
							confirm: (question: string) =>
								new Promise<boolean>(resolve => {
									if (socket.destroyed) return resolve(false);
									pendingAsk = resolve;
									send(socket, {t: 'ask', question: String(question)});
								}),
						}),
						signal: abort.signal,
					};
					const started = Date.now();
					opts.handler({name: f.name, args: f.args, ...(typeof f.caller === 'string' && {caller: f.caller})}, io).then(
						() => {
							opts.log.debug('service run', {command: f.name, status: 'ok', ms: Date.now() - started});
							send(socket, {t: 'done'});
							socket.end();
						},
						(err: unknown) => {
							const e = err as {message?: unknown; kind?: unknown};
							opts.log.info('service run', {command: f.name, status: 'error', ms: Date.now() - started});
							send(socket, {t: 'done', error: {message: typeof e?.message === 'string' ? e.message : String(err), ...(typeof e?.kind === 'string' && {kind: e.kind})}});
							socket.end();
						},
					);
					return;
				}
				default:
					return socket.destroy();
			}
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(file, () => resolve());
	});
	opts.log.info('service listening');
	return {
		close: () =>
			new Promise<void>(resolve => {
				server.close(() => resolve());
				void rm(file, {force: true});
			}),
	};
}

function connect(file: string): Promise<net.Socket> {
	return new Promise((resolve, reject) => {
		const socket = net.createConnection(file);
		socket.once('connect', () => resolve(socket));
		socket.once('error', reject);
	});
}

/** Does a service answer on this socket? */
export async function probe(file: string = serviceSocket()): Promise<boolean> {
	let socket: net.Socket;
	try {
		socket = await connect(file);
	} catch {
		return false;
	}
	return new Promise(resolve => {
		const timer = setTimeout(() => {
			socket.destroy();
			resolve(false);
		}, HELLO_TIMEOUT_MS);
		frames(socket, f => {
			if (f.t !== 'hello') return;
			clearTimeout(timer);
			socket.end();
			resolve(f.v === SERVICE_PROTOCOL);
		});
		socket.on('error', () => resolve(false));
		send(socket, {t: 'hello'});
	});
}

const spanText = (c: unknown): string =>
	typeof c === 'string' ? c : Array.isArray(c) ? c.map(spanText).join('') : typeof (c as {text?: unknown})?.text === 'string' ? (c as {text: string}).text : '';

/** Styled blocks as plain lines, for a window that prints only text. */
export function plainText(blocks: readonly StyledBlock[]): string[] {
	const out: string[] = [];
	for (const b of blocks) {
		if (b.kind === 'line') out.push(b.spans.map(spanText).join(''));
		else if (b.kind === 'text') out.push(b.text);
		else if (b.kind === 'rule') out.push('');
		else if (b.kind === 'table') {
			if (b.head) out.push(b.head.join('  '));
			for (const row of b.rows) out.push(row.map(spanText).join('  '));
		}
	}
	return out;
}

const downError = (cause: unknown) => Object.assign(new Error('the yena service is not running'), {code: SERVICE_DOWN, cause});

export type ServiceConnection = ServiceClient & {
	restart: () => Promise<void>;
	/** `mod reload` in the service, its lines printed through ctx. */
	reload: (args: readonly string[], ctx: CommandContext) => Promise<void>;
};

/** The window's side: a client when a service answers now, else nothing (the window runs the commands itself). */
export async function connectService(file: string = serviceSocket()): Promise<ServiceConnection | undefined> {
	if (!(await probe(file))) return undefined;
	const request = async (first: Frame, ctx: CommandContext): Promise<void> => {
		let socket: net.Socket;
		try {
			socket = await connect(file);
		} catch (err) {
			throw downError(err);
		}
		await new Promise<void>((resolve, reject) => {
			let finished = false;
			const finish = (err?: Error) => {
				if (finished) return;
				finished = true;
				ctx.signal?.removeEventListener('abort', onAbort);
				if (err) reject(err);
				else resolve();
			};
			const onAbort = () => send(socket, {t: 'cancel'});
			ctx.signal?.addEventListener('abort', onAbort);
			socket.on('error', err => finish(err));
			socket.on('close', () => finish(new Error('the yena service closed the connection')));
			frames(socket, f => {
				switch (f.t) {
					case 'print':
						return ctx.print(typeof f.text === 'string' ? f.text : '');
					case 'styled':
						if (Array.isArray(f.blocks)) {
							const blocks = f.blocks as StyledBlock[];
							if (ctx.printStyled) ctx.printStyled(blocks);
							else for (const line of plainText(blocks)) ctx.print(line);
						}
						return;
					case 'ask': {
						const q = typeof f.question === 'string' ? f.question : '';
						const answer = ctx.confirm ? ctx.confirm(q) : Promise.resolve(false);
						void answer.then(
							yes => send(socket, {t: 'answer', yes}),
							() => send(socket, {t: 'answer', yes: false}),
						);
						return;
					}
					case 'done': {
						const e = f.error as {message?: unknown; kind?: unknown} | undefined;
						if (!e) return finish();
						const err = Object.assign(new Error(typeof e.message === 'string' ? e.message : 'the command failed in the yena service'), typeof e.kind === 'string' ? {kind: e.kind} : {});
						return finish(err);
					}
				}
			});
			send(socket, first);
		});
	};
	return {
		run: (run, ctx: CommandContext) =>
			request({t: 'run', name: run.name, args: run.args, ...(run.caller !== undefined && {caller: run.caller}), confirm: ctx.confirm !== undefined}, ctx),
		reload: (args, ctx) => request({t: 'reload', args: [...args]}, ctx),
		restart: async () => {
			try {
				const socket = await connect(file);
				socket.on('error', () => {});
				send(socket, {t: 'restart'});
				socket.end();
			} catch {}
		},
	};
}

const CHANGES_MODULES = new Set(['install', 'i', 'update', 'up', 'remove', 'rm']);

/** Whether a mod line changes the installed modules (help does not). */
export function changesModules(args: readonly string[]): boolean {
	const [sub, ...rest] = args;
	return sub !== undefined && CHANGES_MODULES.has(sub) && !rest.some(a => a === '--help' || a === '-h' || a === 'help');
}

/**
 * The mod command with a restart of the background service after a change, so it runs the modules just installed
 * (it loaded them at its start; a window keeps its own code until reload). The chat it holds ends; reopen resumes it.
 */
export function restartingServiceAfterChange(command: Command, service: () => Pick<ServiceConnection, 'restart'> | undefined): Command {
	return {
		...command,
		run: async (args, ctx) => {
			await command.run(args, ctx);
			const s = service();
			if (!s || !changesModules(args)) return;
			await s.restart();
			ctx.print("Restarted yena's service so it runs the new modules (a chat open there ends; \"chat continue\" resumes it). Reload this window to use them here too.");
		},
	};
}
