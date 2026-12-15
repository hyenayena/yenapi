import {realpathSync} from 'node:fs';
import {registerHooks, type ResolveHookContext, type ResolveFnOutput} from 'node:module';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

export type ModuleMap = {
	roots: string[];
	winners: ReadonlyMap<string, string>;
	hostRoot: string;
	overlay?: string;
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
	};
}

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

const isRelative = (s: string) => s.startsWith('./') || s.startsWith('../');
const isBare = (s: string) => !isRelative(s) && !s.startsWith('/') && !/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(s) && !s.startsWith('#');

type Next = (specifier: string, context?: Partial<ResolveHookContext>) => ResolveFnOutput;

export function resolveAcrossRoots(specifier: string, context: ResolveHookContext, next: Next, map: ModuleMap): ResolveFnOutput {
	const parent = context.parentURL;
	let target: URL | undefined;
	if (specifier.startsWith('file:')) target = new URL(specifier);
	else if (isRelative(specifier) && parent?.startsWith('file:')) target = new URL(specifier, parent);

	if (target) {
		const mapped = mapModulePath(fileURLToPath(target), map);
		if (mapped === undefined) return next(specifier, context);
		const url = pathToFileURL(mapped);
		url.search = target.search;
		url.hash = target.hash;
		return next(url.href, context);
	}

	if (map.overlay !== undefined && isBare(specifier) && parent?.startsWith('file:') && under(fileURLToPath(parent), map.overlay)) {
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
	return undefined;
}

const fileOf = (url: string | undefined): string | undefined => {
	if (!url?.startsWith('file:')) return undefined;
	try {
		return fileURLToPath(url);
	} catch {
		return undefined;
	}
};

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

let active: {map: ModuleMap; state: ReloadState} | undefined;

export function registerModuleHooks(map: ModuleMap): void {
	const resolved = realModuleMap(map);
	if (active) {
		active.map = resolved;
		return;
	}
	const current = (active = {map: resolved, state: createReloadState()});
	registerHooks({
		resolve: (specifier, context, next) => withGeneration(resolveAcrossRoots(specifier, context, next, current.map), context.parentURL, current.map, current.state),
	});
}

/** The running process's reload state (undefined until the hooks are registered). */
export const reloadState = (): ReloadState | undefined => active?.state;

/** Puts in the modules as they are found now (one added or moved since the start), keeping the reload state. */
export function updateModuleMap(map: ModuleMap): void {
	if (active) active.map = realModuleMap(map);
}

/** The named modules' files are imported anew from now on. */
export function bumpGenerations(names: Iterable<string>): void {
	if (!active) throw new Error('the module hooks are not registered');
	for (const name of names) active.state.generations.set(name, (active.state.generations.get(name) ?? 0) + 1);
}
