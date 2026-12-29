import {realpathSync} from 'node:fs';
import {registerHooks, type ResolveHookContext, type ResolveFnOutput} from 'node:module';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {MODULE_MAP} from '../kit/child.js';

export type ModuleMap = {
	roots: string[];
	winners: ReadonlyMap<string, string>;
	hostRoot: string;
	overlay?: string;
	/** The user's changes (changes.ts): where they lie, and which files take the place of the module's own. */
	changes?: ReadonlyMap<string, {dir: string; files: ReadonlyMap<string, string>}>;
};

const real = (p: string) => {
	try {
		return realpathSync(p);
	} catch {
		return path.resolve(p);
	}
};

export function realModuleMap(map: ModuleMap): ModuleMap {
	return {
		roots: map.roots.map(real),
		winners: new Map([...map.winners].map(([name, dir]) => [name, real(dir)])),
		hostRoot: real(map.hostRoot),
		...(map.overlay !== undefined && {overlay: real(map.overlay)}),
		...(map.changes && {changes: new Map([...map.changes].map(([name, c]) => [name, {dir: real(c.dir), files: new Map([...c.files].map(([rel, file]) => [rel, real(file)]))}]))}),
	};
}

const fileOf = (url: string | undefined): string | undefined => {
	if (!url?.startsWith('file:')) return undefined;
	try {
		return fileURLToPath(url);
	} catch {
		return undefined;
	}
};

const under = (file: string, dir: string) => file.startsWith(dir + path.sep);

export function mapModulePath(file: string, map: ModuleMap): string | undefined {
	for (const root of map.roots) {
		if (!under(file, root)) continue;
		const rest = file.slice(root.length + 1);
		const cut = rest.indexOf(path.sep);
		const name = cut === -1 ? rest : rest.slice(0, cut);
		const winner = map.winners.get(name);
		if (winner === undefined) return undefined;
		const mapped = cut === -1 ? winner : path.join(winner, rest.slice(cut + 1));
		return mapped === file ? undefined : mapped;
	}
	return undefined;
}

/** The host's shared code (`src/kit.ts`), asked for from a module outside the host's own folder: the host's file. */
export function mapHostKit(file: string, map: ModuleMap): string | undefined {
	for (const root of map.roots) {
		const kit = path.join(path.dirname(root), 'src', 'kit');
		if (file !== `${kit}.js` && file !== `${kit}.ts`) continue;
		const mapped = path.join(map.hostRoot, 'src', path.basename(file));
		return mapped === file ? undefined : mapped;
	}
	return undefined;
}

/** A file of the user's that takes the place of a module's: the module's file, from which its imports resolve. */
function replacedBy(file: string, map: ModuleMap): string | undefined {
	for (const [name, c] of map.changes ?? []) {
		if (!under(file, c.dir)) continue;
		const winner = map.winners.get(name);
		for (const [rel, own] of c.files) if (own === file && winner !== undefined) return path.join(winner, rel);
	}
	return undefined;
}

/** The file that takes the place of a module's file, if the user changed it. */
export function changedFile(file: string, map: ModuleMap): string | undefined {
	for (const [name, c] of map.changes ?? []) {
		const winner = map.winners.get(name);
		if (winner !== undefined && under(file, winner)) return c.files.get(file.slice(winner.length + 1).split(path.sep).join('/'));
	}
	return undefined;
}

function withChanges(result: ResolveFnOutput, map: ModuleMap): ResolveFnOutput {
	const file = map.changes === undefined ? undefined : fileOf(result.url);
	const own = file === undefined ? undefined : changedFile(file, map);
	if (own === undefined) return result;
	const url = pathToFileURL(own);
	url.search = new URL(result.url).search;
	return {...result, url: url.href};
}

const isRelative = (s: string) => s.startsWith('./') || s.startsWith('../');
const isBare = (s: string) => !isRelative(s) && !s.startsWith('/') && !/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(s) && !s.startsWith('#');

type Next = (specifier: string, context?: Partial<ResolveHookContext>) => ResolveFnOutput;

export function resolveAcrossRoots(specifier: string, context: ResolveHookContext, next: Next, map: ModuleMap): ResolveFnOutput {
	const changed = map.changes === undefined ? undefined : fileOf(context.parentURL);
	const original = changed === undefined ? undefined : replacedBy(changed, map);
	if (original !== undefined) context = {...context, parentURL: pathToFileURL(original).href};
	const parent = context.parentURL;
	let target: URL | undefined;
	if (specifier.startsWith('file:')) target = new URL(specifier);
	else if (isRelative(specifier) && parent?.startsWith('file:')) target = new URL(specifier, parent);

	if (target) {
		const file = fileURLToPath(target);
		const mapped = mapModulePath(file, map) ?? mapHostKit(file, map);
		if (mapped === undefined) return next(specifier, context);
		const url = pathToFileURL(mapped);
		url.search = target.search;
		url.hash = target.hash;
		return next(url.href, context);
	}

	const outside = [map.overlay, ...[...(map.changes?.values() ?? [])].map(c => c.dir)].filter(d => d !== undefined);
	if (isBare(specifier) && parent?.startsWith('file:') && outside.some(d => under(fileURLToPath(parent), d))) {
		try {
			return next(specifier, context);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') throw error;
			return next(specifier, {...context, parentURL: pathToFileURL(map.hostRoot + path.sep).href});
		}
	}
	return next(specifier, context);
}

/**
 * Reloads (`mod reload`): a module's files are imported anew when its generation goes up. Every file of the module
 * (not its own node_modules) resolves with `?yena-gen=<n>` then, a URL node has not seen, so the module and its own
 * imports run again while every other module keeps its instance. The imports between modules are recorded, so a
 * reload can take along the modules that hold the old instance of a reloaded one.
 */
export type ReloadState = {
	generations: Map<string, number>;
	/** Importing module -> the modules whose files it imported. */
	imports: Map<string, Set<string>>;
};

export const GENERATION_PARAM = 'yena-gen';

export const createReloadState = (): ReloadState => ({generations: new Map(), imports: new Map()});

/** The module a file belongs to (its winner's folder), or undefined for the host, other files and a module's node_modules. */
export function moduleOfPath(file: string, map: ModuleMap): string | undefined {
	for (const [name, dir] of map.winners) {
		if (!under(file, dir)) continue;
		return file.slice(dir.length + 1).split(path.sep).includes('node_modules') ? undefined : name;
	}
	for (const [name, c] of map.changes ?? []) if (under(file, c.dir)) return name;
	return undefined;
}


/** Records which module imported which, and tags a reloaded module's files with its generation. */
export function withGeneration(result: ResolveFnOutput, parentURL: string | undefined, map: ModuleMap, state: ReloadState): ResolveFnOutput {
	const file = fileOf(result.url);
	if (file === undefined) return result;
	const target = moduleOfPath(file, map);
	if (target === undefined) return result;
	const parentFile = fileOf(parentURL);
	const from = parentFile === undefined ? undefined : moduleOfPath(parentFile, map);
	if (from !== undefined && from !== target) {
		let set = state.imports.get(from);
		if (!set) state.imports.set(from, (set = new Set()));
		set.add(target);
	}
	const gen = state.generations.get(target);
	if (gen === undefined) return result;
	const url = new URL(result.url);
	url.searchParams.set(GENERATION_PARAM, String(gen));
	return {...result, url: url.href};
}

/** The named modules and every module that imported one of them, again and again (the order is not meaningful). */
export function withDependents(names: Iterable<string>, state: ReloadState): Set<string> {
	const out = new Set(names);
	let grew = true;
	while (grew) {
		grew = false;
		for (const [from, targets] of state.imports) {
			if (out.has(from)) continue;
			for (const t of targets) {
				if (!out.has(t)) continue;
				out.add(from);
				grew = true;
				break;
			}
		}
	}
	return out;
}

/** The modules in an order where a module comes after those it imports (a cycle keeps the names' order). */
export function importOrder(names: readonly string[], state: ReloadState): string[] {
	const set = new Set(names);
	const out: string[] = [];
	const seen = new Set<string>();
	const visit = (name: string, path: Set<string>) => {
		if (seen.has(name) || path.has(name)) return;
		path.add(name);
		for (const dep of [...(state.imports.get(name) ?? [])].sort()) if (set.has(dep)) visit(dep, path);
		path.delete(name);
		seen.add(name);
		out.push(name);
	};
	for (const name of names) visit(name, new Set());
	return out;
}

/** The map as text, for a process of its own (src/kit/child.ts), and back. */
export const writeModuleMap = (map: ModuleMap): string => JSON.stringify({...map, winners: [...map.winners], ...(map.changes && {changes: [...map.changes].map(([name, c]) => [name, {dir: c.dir, files: [...c.files]}])})});

export function readModuleMap(text: string): ModuleMap {
	const {winners, changes, ...raw} = JSON.parse(text) as Omit<ModuleMap, 'winners' | 'changes'> & {winners: [string, string][]; changes?: [string, {dir: string; files: [string, string][]}][]};
	return {...raw, winners: new Map(winners), ...(changes && {changes: new Map(changes.map(([name, c]) => [name, {dir: c.dir, files: new Map(c.files)}]))})};
}

let active: {map: ModuleMap; state: ReloadState} | undefined;

export function registerModuleHooks(map: ModuleMap): void {
	const resolved = realModuleMap(map);
	if (active) {
		active.map = resolved;
		return;
	}
	const current = (active = {map: resolved, state: createReloadState()});
	Object.defineProperty(globalThis, MODULE_MAP, {value: () => (active ? writeModuleMap(active.map) : undefined), configurable: true});
	registerHooks({
		resolve: (specifier, context, next) => withGeneration(withChanges(resolveAcrossRoots(specifier, context, next, current.map), current.map), context.parentURL, current.map, current.state),
	});
}

/** The running process's reload state (undefined until the hooks are registered). */
export const reloadState = (): ReloadState | undefined => active?.state;

/** The file a module's file is read from in the running process (the user's, where they changed it). */
export const presentFile = (file: string): string => (active && changedFile(real(file), active.map)) ?? file;

/** Leaves the user's changes to one module out from now on. */
export function withoutChanges(name: string): void {
	if (active?.map.changes) active.map = {...active.map, changes: new Map([...active.map.changes].filter(([n]) => n !== name))};
}

/** Puts in the modules as they are found now (one added or moved since the start), keeping the reload state. */
export function updateModuleMap(map: ModuleMap): void {
	if (active) active.map = realModuleMap(map);
}

/** The named modules' files are imported anew from now on. */
export function bumpGenerations(names: Iterable<string>): void {
	if (!active) throw new Error('the module hooks are not registered');
	for (const name of names) active.state.generations.set(name, (active.state.generations.get(name) ?? 0) + 1);
}
