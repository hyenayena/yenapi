import {pathToFileURL} from 'node:url';
import type {
	BuildInfo,
	Command,
	CredentialProvider,
	DevFailure,
	EventBus,
	GitSshResolver,
	Logger,
	ModulePlugin,
	ModuleServer,
	PluginHost,
	RulesHostAccess,
	RulesLayout,
	RulesProvider,
	UiCalls,
} from '../api.js';
import type {CredentialBroker} from '../credentials.js';
import type {HostServer} from '../server/server.js';
import {noopLogger} from '../log/index.js';
import {RULES_MODULE, type RulesSlot} from '../rules-provider.js';
import {registerGitSsh, releaseGitSsh} from './git-ssh.js';
import type {Manifest} from './manifest.js';
import {resolveInside} from './paths.js';

export type LoadPluginsOptions = {
	modules: {dir: string; manifest: Manifest}[];
	host: {commands: Command[]};
	events: EventBus;
	dataDirFor: (name: string) => Promise<string>;
	log: (line: string) => void;
	logger?: Logger;
	build?: BuildInfo;
	devFailure?: () => Promise<DevFailure | undefined>;
	credentials?: CredentialBroker;
	rules?: {slot: RulesSlot; layout: () => Promise<RulesLayout>};
	server?: HostServer;
	/** Where a module's view calls go (the `modules` link channel). */
	ui?: {register(module: string, calls: UiCalls): void; unregister?(module: string): void};
	importer?: (url: string) => Promise<unknown>;
	timeoutMs?: number;
};

const CORE = 'core';

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: NodeJS.Timeout;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const names = (commands: Command[]) => commands.map(c => c.name);

function validate(result: unknown): Command[] {
	if (!Array.isArray(result)) throw new Error('plugin must return an array of commands');
	const seen = new Set<string>();
	for (const item of result as Partial<Command>[]) {
		if (!item || typeof item.name !== 'string' || item.name === '' || typeof item.run !== 'function') {
			throw new Error('plugin returned an invalid command');
		}
		if (seen.has(item.name)) throw new Error(`duplicate command "${item.name}"`);
		seen.add(item.name);
	}
	return result as Command[];
}

/** A module's plugin as it runs: its commands, and how it is taken down again for a reload. */
export type LoadedPlugin = {
	name: string;
	version: string;
	commands: Command[];
	/** Runs the module's own disposers (last first), then drops what it registered with the host; returns the failures. */
	dispose: () => Promise<string[]>;
};

/** The modules that have a plugin to load (core runs on its own, as the console). */
export const pluginCandidates = <M extends {manifest: Manifest}>(modules: readonly M[]): M[] =>
	modules
		.filter(m => m.manifest.name !== CORE && m.manifest.runtime === 'node' && m.manifest.entry)
		.sort((a, b) => (a.manifest.name < b.manifest.name ? -1 : a.manifest.name > b.manifest.name ? 1 : 0));

const DISPOSE_MS = 5_000;

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The bus as one module sees it: the same topics, with its subscriptions kept so a reload can drop them. */
function trackedEvents(events: EventBus, offs: Set<() => void>): EventBus {
	return {
		emit: (topic, payload) => events.emit(topic, payload),
		on: (topic, handler) => {
			const off = events.on(topic, handler);
			const once = () => {
				offs.delete(once);
				off();
			};
			offs.add(once);
			return once;
		},
	};
}

/** The server as one module sees it, with its endpoints kept so a reload can drop them. */
function trackedServer(server: ModuleServer, offs: Set<() => void>): ModuleServer {
	const keep = (off: () => void) => {
		const once = () => {
			offs.delete(once);
			off();
		};
		offs.add(once);
		return once;
	};
	return {
		...server,
		registerUpgrade: (path, handle) => keep(server.registerUpgrade(path, handle)),
		handleRequests: handle => keep(server.handleRequests(handle)),
	};
}

/**
 * Loads one module's plugin. `taken` holds the command names in use elsewhere; a name the module returns that is
 * taken refuses it, and its registrations are undone then.
 */
export async function loadPlugin(opts: LoadPluginsOptions, m: {dir: string; manifest: Manifest}, taken: ReadonlySet<string>): Promise<LoadedPlugin> {
	const {dir, manifest} = m;
	const importer = opts.importer ?? ((url: string) => import(url));
	const timeoutMs = opts.timeoutMs ?? 10_000;
	const logger = opts.logger ?? noopLogger;
	const broker = opts.credentials;
	const name = manifest.name;
	if (/[\\/]/.test(name)) throw new Error('invalid module name');
	const file = await resolveInside(dir, manifest.entry as string, 'entry');
	const mod = (await importer(pathToFileURL(file).href)) as {default?: ModulePlugin};
	if (typeof mod.default !== 'function') throw new Error(`${manifest.entry} must export a default function`);
	const plugin = mod.default;
	const rules = opts.rules;
	const offs = new Set<() => void>();
	const disposers: (() => void | Promise<void>)[] = [];
	const host: PluginHost = {
		dataDir: await opts.dataDirFor(name),
		events: trackedEvents(opts.events, offs),
		log: logger.child(name),
		...(opts.build && {build: opts.build}),
		...(opts.devFailure && {devFailure: opts.devFailure}),
		registerGitSsh: (resolve: GitSshResolver) => {
			if (!registerGitSsh(resolve, name)) logger.warn('git ssh resolver ignored', {module: name});
			else offs.add(() => releaseGitSsh(name));
		},
		...(broker && {
			credentials: broker.handleFor(name, manifest.credentials ?? {}),
			registerCredentialProvider: (provider: CredentialProvider) => {
				if (!broker.register(provider, name)) logger.warn('credential provider ignored', {module: name});
				else offs.add(() => broker.release(name));
			},
		}),
		...(rules &&
			name === RULES_MODULE && {
				registerRulesProvider: (provider: RulesProvider): RulesHostAccess => {
					if (!rules.slot.register(provider, name)) logger.warn('rules provider ignored', {module: name});
					else offs.add(() => rules.slot.release(name));
					return {layout: rules.layout};
				},
			}),
		...(opts.server && {server: trackedServer(opts.server.forModule(name), offs)}),
		...(opts.ui && {
			registerUi: (calls: UiCalls) => {
				opts.ui!.register(name, calls);
				offs.add(() => opts.ui!.unregister?.(name));
			},
		}),
		onDispose: dispose => {
			if (typeof dispose !== 'function') throw new Error('onDispose needs a function');
			disposers.push(dispose);
		},
	};
	const dispose = async (): Promise<string[]> => {
		const failures: string[] = [];
		for (const d of disposers.splice(0).reverse()) {
			try {
				await withTimeout(Promise.resolve().then(d), DISPOSE_MS);
			} catch (error) {
				failures.push(reasonOf(error));
				logger.warn('plugin dispose failed', {module: name, reason: reasonOf(error)});
			}
		}
		for (const off of [...offs]) {
			try {
				off();
			} catch {}
		}
		offs.clear();
		return failures;
	};
	try {
		const commands = validate(await withTimeout(Promise.resolve().then(() => plugin(host)), timeoutMs));
		for (const c of commands) {
			if (taken.has(c.name)) throw new Error(`command "${c.name}" is already defined`);
		}
		return {name, version: manifest.version, commands, dispose};
	} catch (error) {
		await dispose();
		throw error;
	}
}

/** Loads every module's plugin in name order; a module that fails is skipped with a warning. */
export async function loadPluginSet(opts: LoadPluginsOptions): Promise<LoadedPlugin[]> {
	const taken = new Set(opts.host.commands.map(c => c.name));
	const loaded: LoadedPlugin[] = [];
	const logger = opts.logger ?? noopLogger;
	for (const m of pluginCandidates(opts.modules)) {
		const started = Date.now();
		try {
			const p = await loadPlugin(opts, m, taken);
			for (const c of p.commands) taken.add(c.name);
			loaded.push(p);
			logger.debug('plugin loaded', {module: p.name, commands: names(p.commands), ms: Date.now() - started});
		} catch (error) {
			const reason = reasonOf(error);
			logger.warn('plugin skipped', {module: m.manifest.name, reason});
			opts.log(`plugin "${m.manifest.name}" skipped: ${reason}`);
		}
	}
	return loaded;
}

export async function loadPlugins(opts: LoadPluginsOptions): Promise<Command[]> {
	return (await loadPluginSet(opts)).flatMap(p => p.commands);
}
