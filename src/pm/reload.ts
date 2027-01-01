import type {Command, CommandContext, CommandSwap, Logger, Subcommand} from '../api.js';
import {usageError} from '../usage-error.js';
import type {Manifest} from './manifest.js';
import {needsRestart} from './activate.js';
import {importOrder, withDependents, type ReloadState} from './module-hooks.js';
import {ChangedFilesFailed, loadPlugin, pluginCandidates, type LoadedPlugin, type LoadPluginsOptions} from './plugins.js';

const CORE = 'core';

export const reloadSubcommand: Subcommand = {
	name: 'reload',
	usage: 'mod reload [name…]',
	description: 'Load modules again from their files in the running service, without a restart',
	args: [{name: 'name', description: 'Module to reload; several separated by spaces (none: every module)'}],
	notes: [
		'With no names every module is reloaded.',
		'Each module is taken down (its own dispose, then its commands, subscriptions, endpoints and providers) and its plugin runs again from the files as they are now.',
		'A module that imports a reloaded one goes along (it would keep the old code otherwise), e.g. every model module with chat.',
		'core is the console itself and is not reloaded: restart the service (./yenapi restart) for its changes.',
		'A chat stays open: its session starts again, its assistant is told, and a turn that was cut off goes on. A run of a reloaded module ends.',
		'The yena app reads the commands and views again after it.',
		'mod install, mod update and mod remove do this by themselves.',
	],
	agent: 'confirm',
};

type Module = {dir: string; manifest: Manifest};

export type ReloaderDeps = {
	/** The options the plugins were loaded with at the start (their modules are replaced by those found now). */
	options: LoadPluginsOptions;
	/** The plugins running now; the reload replaces its entries in place. */
	plugins: LoadedPlugin[];
	/** The host's own commands (their names stay taken). */
	hostCommands: readonly Command[];
	/** The modules that can be loaded now (core among them); the import hooks are told where they are. */
	resolve: () => Promise<Module[]>;
	/** The modules' files are imported anew from now on. */
	bump: (names: readonly string[]) => void;
	state: () => ReloadState | undefined;
	/** Core's swap in the service (undefined elsewhere). */
	swap: () => CommandSwap | undefined;
	/** The modules as found now (the build info the plugins see). */
	onModules?: (modules: Module[]) => Promise<void>;
	/** The modules were taken down and loaded again, all of them or not. */
	onReloaded?: (done: Reloaded) => void;
	log: Logger;
};

/** What the reload did, told on the bus: a module that lost something with it (the chat its sessions) puts it back. */
export const MODULES_RELOADED_TOPIC = 'yena.modules-reloaded';
export type Reloaded = {loaded: string[]; failed: {name: string; reason: string}[]};

/** Said by the installer, which also names modules that have no plugin or are gone. */
export const CHANGED_FLAG = '--changed';
/** Said by `mod changes`: the user's changes to these modules have to load. */
export const STRICT_FLAG = '--with-changes';

export function parseReloadArgs(args: readonly string[]): {all: true} | {all: false; names: string[]; changed?: true; strict?: true} {
	if (args[0] === STRICT_FLAG) return {all: false, names: [...new Set(args.slice(1))], changed: true, strict: true};
	if (args[0] === CHANGED_FLAG) return {all: false, names: [...new Set(args.slice(1))], changed: true};
	if (args.some(a => a.startsWith('-'))) throw usageError(`Unknown option "${args.find(a => a.startsWith('-'))}". See mod help reload`);
	if (args.length === 0) return {all: true};
	return {all: false, names: [...new Set(args)]};
}

const list = (names: readonly string[]) => names.join(', ');

/** `mod reload` in the service: takes the modules down, loads them again and gives core their new commands. */
export function createReloader(deps: ReloaderDeps): (args: readonly string[], print: (line: string) => void) => Promise<void> {
	let running = false;
	return async (args, print) => {
		const parsed = parseReloadArgs(args);
		const swap = deps.swap();
		const state = deps.state();
		if (!swap || !state) throw new Error('mod reload runs in the yena service; this process has no modules to reload');
		if (running) throw new Error('A reload is already in progress');
		running = true;
		const started = Date.now();
		try {
			const modules = await deps.resolve();
			const candidates = new Map(pluginCandidates(modules).map(m => [m.manifest.name, m]));
			const live = new Map(deps.plugins.map(p => [p.name, p]));
			let asked: string[];
			if (parsed.all) {
				asked = [...new Set([...candidates.keys(), ...live.keys()])].sort();
			} else {
				if (parsed.names.includes(CORE)) throw needsRestart('core is the console itself and is not reloaded: restart the service (./yenapi restart) for its changes');
				const unknown = parsed.names.filter(n => !candidates.has(n) && !live.has(n));
				if (unknown.length > 0 && !parsed.changed) throw new Error(`No such module with a plugin: ${list(unknown)} (mod list shows them)`);
				asked = parsed.names.filter(n => !unknown.includes(n));
			}
			const pinned = asked.filter(n => withDependents([n], state).has(CORE));
			if (pinned.length > 0) throw needsRestart(`core uses ${list(pinned)}, so a reload would leave it with the old code: restart the service (./yenapi restart)`);
			const known = (n: string) => candidates.has(n) || live.has(n);
			const all = [...withDependents(asked, state)].filter(known).sort();
			const order = importOrder(all, state);
			const along = all.filter(n => !asked.includes(n));

			// Out of core's list first, so nothing runs a command of a module being taken down.
			const removed = order.flatMap(n => live.get(n)?.commands ?? []);
			await swap(removed, []);
			for (const name of [...order].reverse()) {
				const p = live.get(name);
				if (!p) continue;
				const failures = await p.dispose();
				for (const f of failures) print(`Warning: ${name} did not fully stop: ${f}`);
				const at = deps.plugins.indexOf(p);
				if (at >= 0) deps.plugins.splice(at, 1);
			}

			deps.bump(order);
			await deps.onModules?.(modules);
			const taken = new Set([...deps.hostCommands.map(c => c.name), ...deps.plugins.flatMap(p => p.commands.map(c => c.name))]);
			const strict = new Set(!parsed.all && parsed.strict ? asked : []);
			const options = {...deps.options, modules, strict};
			const added: Command[] = [];
			const loaded: string[] = [];
			const failed: string[] = [];
			const reasons: string[] = [];
			const why: Reloaded['failed'] = [];
			const gone: string[] = [];
			for (const name of order) {
				const m = candidates.get(name);
				if (!m) {
					gone.push(name);
					continue;
				}
				try {
					const p = await loadPlugin(options, m, taken).catch((error: unknown) => {
						if (!(error instanceof ChangedFilesFailed)) throw error;
						options.changes!.leaveOut(name, []);
						return loadPlugin(options, m, taken);
					});
					const off = options.changes?.off.get(name);
					if (off !== undefined) print(`Your changes to ${name} are off, it runs without them: ${off}`);
					for (const problem of options.changes?.of.get(name)?.problems ?? []) print(`Your changes to ${name}: ${problem}`);
					for (const c of p.commands) taken.add(c.name);
					deps.plugins.push(p);
					added.push(...p.commands);
					loaded.push(`${name} ${p.version}`);
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					// One that came along and did not run before is not broken by this.
					if (asked.includes(name) || live.has(name)) {
						failed.push(name);
						reasons.push(`${name} did not load: ${reason}`);
						why.push({name, reason});
					}
					deps.log.warn('plugin reload failed', {module: name, err: error});
					print(`Error: ${name} did not load: ${reason}`);
				}
			}
			deps.plugins.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
			await swap([], added);
			deps.onReloaded?.({loaded: [...loaded], failed: why});

			deps.log.info('modules reloaded', {asked, along, loaded: loaded.length, failed, gone, ms: Date.now() - started});
			if (loaded.length > 0) print(`Reloaded ${list(loaded)}`);
			if (along.length > 0) print(`Went along: ${list(along)} (they import a reloaded module)`);
			if (gone.length > 0) print(`Stopped: ${list(gone)} (no longer installed)`);
			if (failed.length > 0) throw new Error(parsed.all || !parsed.changed ? `${list(failed)} did not load; fix and run mod reload again` : reasons.join('; '));
		} finally {
			running = false;
		}
	};
}

/** The mod command with `reload`, which runs where `reload` says (the service, or sent there). */
export function withReload(command: Command, reload: (args: readonly string[], ctx: CommandContext) => Promise<void>): Command {
	const subs = command.subcommands ?? [];
	const at = subs.findIndex(s => s.name === 'list');
	return {
		...command,
		description: 'Install, update, reload, remove and list modules',
		subcommands: at < 0 ? [...subs, reloadSubcommand] : [...subs.slice(0, at), reloadSubcommand, ...subs.slice(at)],
		run: (args, ctx) => {
			const [sub, ...rest] = args;
			if (sub === 'reload' && !rest.some(a => a === '--help' || a === '-h' || a === 'help')) return reload(rest, ctx);
			return command.run(args, ctx);
		},
	};
}
