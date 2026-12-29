import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {MANIFEST_FILE} from './manifest.js';

// What a module may import: its own files, other modules' public entries through src/deps, and of the host the types of
// src/api.ts and, through src/deps/host.ts, the shared code of src/kit.ts.

const PUBLIC: Record<string, string[]> = {core: ['src/kit/text.ts', 'src/kit/ui.ts']};
const DEFAULT_PUBLIC = ['src/public.ts', 'src/public-ui.ts'];
const HOST_TYPES = 'src/api.ts';
const HOST_KIT = 'src/kit.ts';
const DEPS = 'src/deps/';

type Ref = {spec: string; typeOnly: boolean; kind: 'static' | 'dynamic' | 'url'};
type Declared = Record<string, {optional?: boolean}>;

export type BoundaryProblem = {module: string; text: string};
/** The host's folder and where each module is; the modules are judged as if they lay side by side in `modules/`. */
export type ModuleTree = {hostRoot: string; modules: ReadonlyMap<string, string>};

function refs(source: string): Ref[] {
	const out: Ref[] = [];
	const stat = /(?:^|\n)\s*(import|export)(\s+type\b)?[^'";]*?\bfrom\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g;
	for (const m of source.matchAll(stat)) out.push({spec: (m[3] ?? m[4]) as string, typeOnly: Boolean(m[2]), kind: 'static'});
	for (const m of source.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)(\.[A-Z])?/g)) out.push({spec: m[1] as string, typeOnly: Boolean(m[2]), kind: 'dynamic'});
	for (const m of source.matchAll(/new URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g)) {
		if (/\.(ts|tsx|mts|js|mjs)$/.test(m[1] as string)) out.push({spec: m[1] as string, typeOnly: false, kind: 'url'});
	}
	return out;
}

function sources(dir: string, rel: string): string[] {
	const abs = path.join(dir, rel);
	if (!existsSync(abs)) return [];
	return readdirSync(abs, {withFileTypes: true}).flatMap(e => {
		if (e.name === 'node_modules' || e.name.startsWith('.')) return [];
		const child = `${rel}/${e.name}`;
		return e.isDirectory() ? sources(dir, child) : e.isFile() && /\.(ts|tsx|mts|mjs|js)$/.test(e.name) ? [child] : [];
	});
}

const under = (file: string, dir: string): boolean => file.startsWith(`${dir}/`);

/** The import rules `names` break; the other modules of the tree are only looked up. */
export function boundaryProblems(tree: ModuleTree, names: readonly string[] = [...tree.modules.keys()].sort()): BoundaryProblem[] {
	const problems: BoundaryProblem[] = [];
	const add = (module: string, text: string) => problems.push({module, text});

	// Paths as in a checkout, whatever folder a module is really in: `src/api.ts`, `modules/<name>/src/…`.
	const real = (p: string): string => {
		const [first, name, ...rest] = p.split('/');
		const dir = first === 'modules' && name !== undefined ? tree.modules.get(name) : undefined;
		return dir === undefined ? path.join(tree.hostRoot, p) : path.join(dir, ...rest);
	};
	const isFile = (p: string): boolean => statSync(real(p), {throwIfNoEntry: false})?.isFile() === true;
	const toTs = (p: string): string => [p, p.replace(/\.js$/, '.ts'), p.replace(/\.js$/, '.tsx'), `${p}.ts`].find(isFile) ?? p.replace(/\.js$/, '.ts');
	const resolve = (from: string, spec: string): string => path.posix.join(path.posix.dirname(from), spec);
	const read = (p: string): Ref[] => refs(readFileSync(real(p), 'utf8'));
	const publicOf = (name: string): string[] => (PUBLIC[name] ?? DEFAULT_PUBLIC).map(p => `modules/${name}/${p}`);
	const isUiEntry = (p: string): boolean => p === 'modules/core/src/kit/ui.ts' || /^modules\/[^/]+\/src\/public-ui\.ts$/.test(p);
	const short = (p: string): string => p.replace(/^modules\//, '');

	const declared = new Map<string, Declared>();
	for (const [name, dir] of tree.modules) {
		declared.set(name, (JSON.parse(readFileSync(path.join(dir, MANIFEST_FILE), 'utf8')) as {dependencies?: Declared}).dependencies ?? {});
	}
	const required = (name: string): string[] => Object.entries(declared.get(name) ?? {}).flatMap(([dep, d]) => (tree.modules.has(dep) && d.optional !== true ? [dep] : []));

	for (const name of names) {
		const dir = tree.modules.get(name)!;
		const used = new Set<string>();
		for (const area of ['src', 'tests']) {
			for (const rel of sources(dir, area)) {
				const file = `modules/${name}/${rel}`;
				for (const ref of read(file)) {
					if (!ref.spec.startsWith('.')) continue;
					const target = resolve(file, ref.spec);
					if (target === `modules/${name}` || under(target, `modules/${name}`)) continue;
					const where = `${name}/${rel}: ${ref.spec}`;
					if (toTs(target) === HOST_TYPES) {
						if (!ref.typeOnly) add(name, `${where} imports host values (only \`import type\` from src/api.ts)`);
						continue;
					}
					if (toTs(target) === HOST_KIT) {
						if (rel !== `${DEPS}host.ts`) add(name, `${where}: only src/deps/host.ts imports the host's shared code`);
						continue;
					}
					if (!under(target, 'modules')) {
						add(name, target.startsWith('../') ? `${where} leaves the modules` : `${where} reaches into the host (only src/api.ts types and src/kit.ts)`);
						continue;
					}
					const other = target.split('/')[1] as string;
					const dep = declared.get(name)?.[other];
					if (!tree.modules.has(other)) {
						// Not installed, which an optional one may be: its entry cannot be looked at.
						if (dep?.optional !== true) add(name, `${where} leaves the modules`);
						continue;
					}
					if (area === 'tests') {
						add(name, `${where}: tests import their own module and host types only`);
						continue;
					}
					if (!publicOf(other).includes(toTs(target))) add(name, `${where} is not ${other}'s public entry`);
					if (!rel.startsWith(DEPS)) add(name, `${where}: only adapter files (src/deps/*.ts) import other modules`);
					if (!dep) add(name, `${where}: ${other} is not in ${name}'s yena.json dependencies`);
					else if (ref.kind === 'url' && dep.optional !== true) add(name, `${where}: ${other} is loaded at runtime, so ${name}'s yena.json must declare it with "optional": true`);
					// A type-only import is erased at runtime, so it loads nothing of an optional dependency.
					else if (ref.kind !== 'url' && !ref.typeOnly && dep.optional === true) add(name, `${where}: ${other} is imported statically, so ${name}'s yena.json must not declare it optional`);
					used.add(other);
				}
			}
		}
		// An optional dependency may be reached only through the host (its credentials) or a computed URL: its
		// version range still holds, so only a required one has to be imported.
		for (const dep of required(name)) if (!used.has(dep)) add(name, `${name}/${MANIFEST_FILE}: dependency ${dep} is declared but never imported`);
	}

	const state = new Map<string, 'open' | 'done'>();
	const visit = (n: string, trail: string[]): void => {
		if (state.get(n) === 'done') return;
		if (state.get(n) === 'open') {
			add(n, `dependency cycle: ${[...trail.slice(trail.indexOf(n)), n].join(' -> ')}`);
			return;
		}
		state.set(n, 'open');
		// An optional dependency is loaded when it is there, at runtime: it sets no order, so it makes no cycle.
		for (const d of required(n)) visit(d, [...trail, n]);
		state.set(n, 'done');
	};
	for (const n of names) visit(n, []);

	for (const name of names) {
		for (const entry of publicOf(name)) {
			if (!isFile(entry) || isUiEntry(entry)) continue;
			const seen = new Set<string>();
			const stack = [entry];
			while (stack.length > 0) {
				const file = stack.pop() as string;
				if (seen.has(file) || !isFile(file)) continue;
				seen.add(file);
				for (const ref of read(file)) {
					if (ref.typeOnly) continue;
					if (/^(react|ink)(\/|$)/.test(ref.spec)) add(name, `${short(entry)} loads ${ref.spec} (through ${short(file)})`);
					else if (ref.spec.startsWith('.')) {
						const next = toTs(resolve(file, ref.spec));
						if (isUiEntry(next)) add(name, `${short(entry)} reaches the UI entry ${short(next)}`);
						else stack.push(next);
					}
				}
			}
		}
	}
	return problems;
}
