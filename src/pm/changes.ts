import {randomUUID} from 'node:crypto';
import {cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {ModuleDataFile, ModuleSkill} from '../api.js';
import {writeFileAtomic} from '../kit/files.js';
import {noted} from '../log/index.js';
import {pathProblem, readRegularFile} from './module-data.js';
import {run} from './run.js';
import {readModuleSkills} from './skills.js';

/**
 * The user's changes to a module, kept outside its code (`<YENA_DATA>/host/changes/<module>`), so an update of the
 * module does not touch them:
 *
 *   extend.ts               adds to the module's commands or wraps them (ModuleExtension); what it imports lies beside it
 *   skills/<name>/SKILL.md  one more skill, or another text for the module's skill of that name
 *   files/<path>            takes the place of one of the module's own files in src/; base/<path> is what it was made from
 *
 * A replaced file whose module file changed since is merged with it (merged/<path>, made again whenever needed; files/
 * and base/ stay as the user made them). Where both changed the same lines the module's own file runs until the user
 * settles it.
 */
export const EXTEND = 'extend.ts';
const ABOUT = 'changes.json';
const [FILES, BASE, MERGED, SKILLS] = ['files', 'base', 'merged', 'skills'] as const;
const PREVIOUS = '.previous';
/** The console's own module: broken changes there would leave nothing to take them back with. */
const CLOSED = new Set(['core']);
const LIMITS = {files: 500, fileBytes: 1024 * 1024};
const CONFLICT = /^<{7} /m;

export type Changes = {
	module: string;
	dir: string;
	/** The module's version they were made for. */
	madeFor: string;
	extend: boolean;
	skills: ModuleSkill[];
	/** Path in the module -> the file that takes its place. */
	files: Map<string, string>;
	/** What of the changes does not take effect, and why. */
	problems: string[];
};

type Installed = {dir: string; manifest: {name: string; version: string}};

async function exists(p: string): Promise<boolean> {
	return lstat(p).then(
		() => true,
		() => false,
	);
}

/** The regular files under a folder as sorted relative paths; links are not followed. */
async function filesIn(dir: string, rel = ''): Promise<string[]> {
	const entries = await readdir(path.join(dir, rel), {withFileTypes: true}).catch((err: NodeJS.ErrnoException) => {
		if (err.code === 'ENOENT') return [];
		throw err;
	});
	const out: string[] = [];
	for (const e of entries) {
		if (e.name === '.git' || e.name === 'node_modules') continue;
		const child = rel === '' ? e.name : `${rel}/${e.name}`;
		if (e.isDirectory()) out.push(...(await filesIn(dir, child)));
		else if (e.isFile()) out.push(child);
		else throw new Error(`${child} is a link or a special file`);
	}
	return out.sort();
}

/** The user's version of a file brought onto the module's present one; `clean` is false where both changed the same lines. */
async function merge(own: string, base: string, now: string): Promise<{text: string; clean: boolean}> {
	const dir = await mkdtemp(path.join(tmpdir(), 'yena-merge-'));
	try {
		const names = {own, base, now};
		for (const [name, text] of Object.entries(names)) await writeFile(path.join(dir, name), text);
		// Changes the file in place; its status is the number of conflicts.
		const args = ['merge-file', '-L', 'your changes', '-L', 'made from', '-L', 'the module now', 'own', 'base', 'now'];
		const clean = await run('git', args, {cwd: dir}).then(
			() => true,
			(err: Error) => {
				if (/exited with code (?:[1-9]|[1-9]\d|1[01]\d|12[0-7])\b/.test(err.message)) return false;
				throw err;
			},
		);
		return {text: await readFile(path.join(dir, 'own'), 'utf8'), clean};
	} finally {
		await rm(dir, {recursive: true, force: true});
	}
}

export class ChangeStore {
	readonly #root: string;
	constructor(root: string) {
		this.#root = root;
	}

	dirOf(module: string): string {
		return path.join(this.#root, module);
	}

	async names(): Promise<string[]> {
		const entries = await readdir(this.#root, {withFileTypes: true}).catch(noted('changes not listed', []));
		return entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name).sort();
	}

	/** The changes to one module as they hold for the module as it is now; undefined when there are none. */
	async read(m: Installed): Promise<Changes | undefined> {
		const {name} = m.manifest;
		const dir = this.dirOf(name);
		if (CLOSED.has(name) || !(await exists(path.join(dir, ABOUT)))) return undefined;
		const about = JSON.parse(await readFile(path.join(dir, ABOUT), 'utf8')) as {madeFor?: unknown};
		const out: Changes = {module: name, dir, madeFor: String(about.madeFor ?? ''), extend: await exists(path.join(dir, EXTEND)), skills: [], files: new Map(), problems: []};
		for (const rel of await filesIn(path.join(dir, FILES))) {
			const now = await readFile(path.join(m.dir, rel), 'utf8').catch(noted('changed file is gone from the module', undefined));
			if (now === undefined) {
				out.problems.push(`${rel}: the module has no such file any more`);
				continue;
			}
			const [own, base] = await Promise.all([readFile(path.join(dir, FILES, rel), 'utf8'), readFile(path.join(dir, BASE, rel), 'utf8')]);
			if (now === base) {
				out.files.set(rel, path.join(dir, FILES, rel));
				continue;
			}
			if (now === own) continue;
			const {text, clean} = await merge(own, base, now);
			if (!clean) {
				out.problems.push(`${rel}: the module changed the same lines, so its own file runs; settle it with: mod changes start ${name} <folder>`);
				continue;
			}
			const merged = path.join(dir, MERGED, rel);
			if ((await readFile(merged, 'utf8').catch(noted('merged file not read', undefined))) !== text) {
				await mkdir(path.dirname(merged), {recursive: true});
				await writeFileAtomic(merged, text);
			}
			out.files.set(rel, merged);
		}
		const skills = await readModuleSkills(dir, (await filesIn(path.join(dir, SKILLS))).filter(f => /^[^/]+\/SKILL\.md$/.test(f)).map(f => `${SKILLS}/${f}`));
		out.skills = skills.skills;
		out.problems.push(...skills.problems);
		return out;
	}

	/** Every installed module's changes. Ones that cannot be read are left out and told through `problem`. */
	async readAll(modules: readonly Installed[], problem: (module: string, err: unknown) => void): Promise<Map<string, Changes>> {
		const out = new Map<string, Changes>();
		const have = new Set(await this.names());
		for (const m of modules) {
			if (!have.has(m.manifest.name)) continue;
			try {
				const c = await this.read(m);
				if (c) out.set(m.manifest.name, c);
			} catch (err) {
				problem(m.manifest.name, err);
			}
		}
		return out;
	}

	/**
	 * Writes the changes into a folder to work on: those there are, or a start. `take` puts copies of module files there
	 * to change. A file the module changed too comes merged, with conflict marks where both changed the same lines.
	 */
	async start(m: Installed, folder: string, take: readonly string[]): Promise<{conflicts: string[]}> {
		const {name} = m.manifest;
		if (CLOSED.has(name)) throw new Error(`${name} is the console itself and takes no changes from outside its code`);
		const dir = this.dirOf(name);
		const conflicts: string[] = [];
		for (const rel of take) await this.#replaceable(m, rel);
		await mkdir(folder);
		for (const rel of await filesIn(dir)) {
			const top = rel.split('/')[0];
			if (top === BASE || top === MERGED || top === ABOUT || top === 'package.json') continue;
			let text: string | Buffer = await readFile(path.join(dir, rel));
			if (top === FILES) {
				const inside = rel.slice(FILES.length + 1);
				const now = await readFile(path.join(m.dir, inside), 'utf8').catch(noted('changed file is gone from the module', undefined));
				if (now === undefined) continue;
				const merged = await merge(text.toString('utf8'), await readFile(path.join(dir, BASE, inside), 'utf8'), now);
				if (!merged.clean) conflicts.push(inside);
				text = merged.text;
			}
			await mkdir(path.dirname(path.join(folder, rel)), {recursive: true});
			await writeFile(path.join(folder, rel), text);
		}
		for (const rel of take) {
			const to = path.join(folder, FILES, rel);
			if (await exists(to)) continue;
			await mkdir(path.dirname(to), {recursive: true});
			await cp(path.join(m.dir, rel), to);
		}
		if (!(await exists(path.join(folder, EXTEND))) && take.length === 0 && !(await exists(dir))) await writeFile(path.join(folder, EXTEND), STARTER);
		return {conflicts};
	}

	async #replaceable(m: Installed, rel: string): Promise<string> {
		if (pathProblem(rel) || !/^src\/.+\.(ts|tsx|js|mjs)$/.test(rel)) throw new Error(`${rel}: only code in the module's src/ can be replaced`);
		const read = await readRegularFile(path.join(m.dir, rel), LIMITS.fileBytes);
		if (read.kind !== 'file') throw new Error(`${rel}: ${m.manifest.name} has no such file`);
		return Buffer.from(read.file.data).toString('utf8');
	}

	/** Puts a folder's changes in place of those there are; `back` takes that back. */
	async put(m: Installed, folder: string): Promise<void> {
		const {name, version} = m.manifest;
		if (CLOSED.has(name)) throw new Error(`${name} is the console itself and takes no changes from outside its code`);
		const all = await filesIn(folder);
		if (all.length === 0) throw new Error(`${folder} has no changes in it`);
		if (all.length > LIMITS.files) throw new Error(`${folder} has more than ${LIMITS.files} files`);
		const next = path.join(this.#root, `.next-${randomUUID()}`);
		try {
			let effect = false;
			for (const rel of all) {
				const [top, ...rest] = rel.split('/');
				const inside = rest.join('/');
				if (top === BASE || top === MERGED || rel === ABOUT || rel === 'package.json') continue;
				if (pathProblem(rel)) throw new Error(`${rel}: this path ${pathProblem(rel)}`);
				const read = await readRegularFile(path.join(folder, rel), LIMITS.fileBytes);
				if (read.kind !== 'file') throw new Error(`${rel} cannot be read or is over ${LIMITS.fileBytes} bytes`);
				const text = Buffer.from(read.file.data).toString('utf8');
				if (top === FILES) {
					const base = await this.#replaceable(m, inside);
					if (CONFLICT.test(text)) throw new Error(`${rel} still has conflict marks (<<<<<<<): keep the lines you want and take the marks out`);
					// A copy nobody changed replaces nothing, and would hold back the module's next version of it.
					if (text === base) continue;
					await place(path.join(next, BASE, inside), base);
				}
				if (top === FILES || top === SKILLS || rel === EXTEND) effect = true;
				await place(path.join(next, rel), read.file.data);
			}
			if (!effect) throw new Error(`${folder} changes nothing: it needs ${EXTEND}, ${SKILLS}/<name>/SKILL.md or a changed file in ${FILES}/`);
			const skills = await readModuleSkills(next, (await filesIn(path.join(next, SKILLS))).filter(f => f.endsWith('SKILL.md')).map(f => `${SKILLS}/${f}`));
			if (skills.problems.length > 0) throw new Error(skills.problems.join('; '));
			await place(path.join(next, ABOUT), `${JSON.stringify({module: name, madeFor: version}, null, '\t')}\n`);
			await place(path.join(next, 'package.json'), '{"type": "module"}\n');
			await this.#swap(name, next);
		} finally {
			await rm(next, {recursive: true, force: true});
		}
	}

	/** Puts `next` (or nothing) in place; what was there becomes the previous changes. */
	async #swap(module: string, next?: string): Promise<void> {
		const dir = this.dirOf(module);
		const previous = path.join(this.#root, PREVIOUS, module);
		const old = path.join(this.#root, `.old-${randomUUID()}`);
		await mkdir(path.join(this.#root, PREVIOUS), {recursive: true});
		if (await exists(previous)) await rename(previous, old);
		// With no changes before, an empty folder says that going back means none.
		if (await exists(dir)) await rename(dir, previous);
		else await mkdir(previous);
		if (next !== undefined) await rename(next, dir);
		await rm(old, {recursive: true, force: true});
	}

	/** Takes the changes off; `back` brings them back. */
	async drop(module: string): Promise<void> {
		if (!(await exists(this.dirOf(module)))) throw new Error(`There are no changes to ${module}`);
		await this.#swap(module);
	}

	/** Changes places with the changes there were before the last apply, drop or back. */
	async back(module: string): Promise<void> {
		const previous = path.join(this.#root, PREVIOUS, module);
		if (!(await exists(previous))) throw new Error(`There are no earlier changes to ${module}`);
		const next = path.join(this.#root, `.next-${randomUUID()}`);
		await rename(previous, next);
		await this.#swap(module, (await exists(path.join(next, ABOUT))) ? next : undefined);
		await rm(next, {recursive: true, force: true});
	}

	/** The changes as files for an export, without what is made again from them. */
	async pack(module: string): Promise<ModuleDataFile[]> {
		const dir = this.dirOf(module);
		const out: ModuleDataFile[] = [];
		for (const rel of await filesIn(dir)) {
			if (rel.startsWith(`${MERGED}/`)) continue;
			const read = await readRegularFile(path.join(dir, rel), LIMITS.fileBytes);
			if (read.kind === 'file') out.push({path: rel, ...read.file});
		}
		return out;
	}

	async unpack(module: string, files: readonly ModuleDataFile[]): Promise<void> {
		if (!files.some(f => f.path === ABOUT)) throw new Error(`${module}: its changes in the file have no ${ABOUT}`);
		const next = path.join(this.#root, `.next-${randomUUID()}`);
		try {
			for (const f of files) {
				const problem = pathProblem(f.path);
				if (problem) throw new Error(`${module}: a path of its changes ${problem}`);
				await place(path.join(next, ...f.path.split('/')), f.data);
			}
			await this.#swap(module, next);
		} finally {
			await rm(next, {recursive: true, force: true});
		}
	}
}

async function place(file: string, data: string | Uint8Array): Promise<void> {
	await mkdir(path.dirname(file), {recursive: true});
	await writeFile(file, data, {mode: 0o600});
}

/** The module's skills with the user's: one of the same name takes the place of the module's. */
export const withSkills = (own: readonly ModuleSkill[], changes: Changes | undefined): ModuleSkill[] => {
	const added = changes?.skills ?? [];
	return [...own.filter(s => !added.some(a => a.name === s.name)), ...added];
};

const STARTER = `// Your changes to the module: gets its commands and gives back those yena is to have. Change copies, as here, not the
// commands themselves. \`host\` is what the module got from yena; \`host.load('src/public.ts')\` gives one of its files.
//
// export default (commands, host) =>
// 	commands.map(c =>
// 		c.name !== 'task'
// 			? c
// 			: {
// 					...c,
// 					subcommands: [...(c.subcommands ?? []), {name: 'mine', usage: 'task mine', description: 'What it does', agent: 'confirm'}],
// 					run: (args, ctx) => (args[0] === 'mine' ? ctx.print('mine') : c.run(args, ctx)),
// 				},
// 	);
export default commands => commands;
`;
