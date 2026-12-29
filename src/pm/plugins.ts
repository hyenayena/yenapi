import path from 'node:path';
import {pathToFileURL} from 'node:url';
import type {
	BuildInfo,
	Command,
	CredentialProvider,
	DevFailure,
	EventBus,
	GitSshResolver,
	Logger,
	ModuleExtension,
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
import {noopLogger, tracedCommand} from '../log/index.js';
import {RULES_MODULE, type RulesSlot} from '../rules-provider.js';
import {registerGitSsh, releaseGitSsh} from './git-ssh.js';
import {EXTEND, type Changes} from './changes.js';
import type {Manifest} from './manifest.js';
import {resolveInside} from './paths.js';

export type LoadPluginsOptions = {
	/** Gives the interpreter that has the Python libraries a module asks for. */
	python?: (module: string, requirements: readonly string[]) => Promise<string>;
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
	/** The user's changes to the modules; `leaveOut` makes the module's files its own again, `off` holds why. */
	changes?: {
		of: ReadonlyMap<string, Changes>;
		/** Changes that do not load with the module as it is, and why; the module runs without them. */
		off: Map<string, string>;
		/** The module's files are its own again; it and the modules in `along` are imported anew. */
		leaveOut: (module: string, along: readonly string[]) => void;
	};
	/** A module whose changes do not load fails then, instead of running without them. */
	strict?: ReadonlySet<string>;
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
	python?: string;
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

/** The module did not load with the user's files in it. They are off now, and it has to be loaded anew (`leaveOut`). */
export class ChangedFilesFailed extends Error {}

function filesFailed(opts: LoadPluginsOptions, name: string, error: unknown): unknown {
	if (opts.strict?.has(name) || !changesOf(opts, name)?.files.size) return error;
	opts.changes!.off.set(name, `the module does not load with your files: ${reasonOf(error)}`);
	(opts.logger ?? noopLogger).warn('changes to a module left out', {module: name, err: error});
	return new ChangedFilesFailed(reasonOf(error));
}

/** The changes that hold for a module now. */
const changesOf = (opts: LoadPluginsOptions, name: string): Changes | undefined => (opts.changes?.off.has(name) ? undefined : opts.changes?.of.get(name));

async function extended(commands: Command[], changes: Changes, dir: string, host: PluginHost, importer: (url: string) => Promise<unknown>): Promise<Command[]> {
	const mod = (await importer(pathToFileURL(path.join(changes.dir, EXTEND)).href)) as {default?: ModuleExtension};
	if (typeof mod.default !== 'function') throw new Error(`${EXTEND} must export a default function`);
	return validate(await mod.default(commands, {...host, load: async file => importer(pathToFileURL(await resolveInside(dir, file, 'load')).href)}));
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
	const changes = changesOf(opts, name);
	const file = await resolveInside(dir, manifest.entry as string, 'entry');
	const python = manifest.python && (await opts.python?.(name, manifest.python));
	const mod = (await importer(pathToFileURL(file).href).catch((error: unknown) => {
		throw filesFailed(opts, name, error);
	})) as {default?: ModulePlugin};
	if (typeof mod.default !== 'function') throw filesFailed(opts, name, new Error(`${manifest.entry} must export a default function`));
	const plugin = mod.default;
	const rules = opts.rules;
	const offs = new Set<() => void>();
	const disposers: (() => void | Promise<void>)[] = [];
	const host: PluginHost = {
		dataDir: await opts.dataDirFor(name),
		events: trackedEvents(opts.events, offs),
		log: logger.child(name),
		...(python !== undefined && {python}),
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
			} catch (err) {
				logger.warn('plugin registration not dropped', {module: name, err});
			}
		}
		offs.clear();
		return failures;
	};
	try {
		const free = (list: Command[]): Command[] => {
			for (const c of list) if (taken.has(c.name)) throw new Error(`command "${c.name}" is already defined`);
			return list;
		};
		let commands = free(validate(await withTimeout(Promise.resolve().then(() => plugin(host)), timeoutMs)));
		if (changes?.extend) {
			try {
				commands = free(await withTimeout(extended(commands, changes, dir, host, importer), timeoutMs));
			} catch (error) {
				if (opts.strict?.has(name)) throw error;
				opts.changes!.off.set(name, `${EXTEND}: ${reasonOf(error)}`);
				logger.warn('changes to a module left out', {module: name, err: error});
			}
		}
		for (const c of commands) tracedCommand(c, logger.child(name));
		return {name, version: manifest.version, commands, ...(python !== undefined && {python}), dispose};
	} catch (error) {
		await dispose();
		throw filesFailed(opts, name, error);
	}
}

/** Loads every module's plugin in name order; a module that fails is skipped with a warning. */
export async function loadPluginSet(opts: LoadPluginsOptions): Promise<LoadedPlugin[]> {
	const taken = new Set(opts.host.commands.map(c => c.name));
	const loaded: LoadedPlugin[] = [];
	const logger = opts.logger ?? noopLogger;
	const candidates = pluginCandidates(opts.modules);
	for (const m of candidates) {
		const started = Date.now();
		try {
			const p = await loadPlugin(opts, m, taken);
			for (const c of p.commands) taken.add(c.name);
			loaded.push(p);
			logger.debug('plugin loaded', {module: p.name, commands: names(p.commands), ms: Date.now() - started});
		} catch (error) {
			if (error instanceof ChangedFilesFailed) {
				// Modules loaded before may hold files of this one, so all of them start again, now with its own files.
				for (const p of loaded.reverse()) await p.dispose();
				opts.changes!.leaveOut(m.manifest.name, candidates.map(c => c.manifest.name));
				return loadPluginSet(opts);
			}
			const reason = reasonOf(error);
			logger.warn('plugin skipped', {module: m.manifest.name, err: error});
			opts.log(`plugin "${m.manifest.name}" skipped: ${reason}`);
		}
	}
	return loaded;
}

export async function loadPlugins(opts: LoadPluginsOptions): Promise<Command[]> {
	return (await loadPluginSet(opts)).flatMap(p => p.commands);
}
