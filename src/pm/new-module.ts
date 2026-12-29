import {existsSync} from 'node:fs';
import {cp, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {ModuleTree} from './boundaries.js';
import {TEMPLATE} from './layout.js';
import {fetchSource, NPM_INSTALL} from './stage-install.js';
import {MODULE_NAME, readManifest, RESERVED_NAMES} from './manifest.js';
import {run, type Log} from './run.js';
import {parseSource} from './source.js';

export type NewModule = {name: string; folder: string; description?: string; template?: string};

const TEXT = /\.(ts|tsx|md|json|yml|yaml)$|^\.(gitignore|yenarules)$|^LICENSE$/;

/** Writes a module of the given name into a new folder, made from the template repository. It runs nowhere until installed. */
export async function newModule({name, folder, description, template = TEMPLATE}: NewModule, log: Log): Promise<void> {
	if (!MODULE_NAME.test(name) || RESERVED_NAMES.has(name)) throw new Error(`"${name.slice(0, 64)}" cannot be a module's name: lowercase letters, digits, ".", "_" or "-"`);
	if (existsSync(folder)) throw new Error(`${folder} is there already; name a folder that is not`);
	if (!existsSync(path.dirname(folder))) throw new Error(`There is no folder ${path.dirname(folder)}`);
	const temp = await mkdtemp(path.join(tmpdir(), 'yena-new-'));
	try {
		const from = path.join(temp, 'template');
		await fetchSource(parseSource(template, '/'), from, log);
		const old = await readManifest(from);
		const files = (await readdir(from, {recursive: true, withFileTypes: true})).filter(e => e.isFile() && TEXT.test(e.name)).map(e => path.join(e.parentPath, e.name));
		for (const file of files) {
			const text = await readFile(file, 'utf8');
			let made = text.replaceAll(old.name, name);
			if (description && old.description) {
				made = made.replaceAll(old.description, file.endsWith('.json') ? JSON.stringify(description).slice(1, -1) : description);
			}
			if (made !== text) await writeFile(file, made);
		}
		const skills = path.join(from, 'skills');
		if (existsSync(path.join(skills, old.name))) await rename(path.join(skills, old.name), path.join(skills, name));
		await readManifest(from);
		await cp(from, folder, {recursive: true, errorOnExist: true, force: false});
	} finally {
		await rm(temp, {recursive: true, force: true});
	}
}

const LEFT_OUT = new Set(['node_modules', '.git', '.runtime', 'dist']);

/** Checks the types of a module and runs its tests beside the host and the modules it depends on, in a folder of their own. */
export async function testModule(tree: ModuleTree, name: string, log: Log): Promise<void> {
	const root = await mkdtemp(path.join(tmpdir(), 'yena-test-'));
	const copy = (from: string, to: string) => cp(from, to, {recursive: true, filter: f => !LEFT_OUT.has(path.basename(f)) || f === from});
	try {
		for (const part of ['src', 'tsconfig.json', 'package.json']) await copy(path.join(tree.hostRoot, part), path.join(root, part));
		await symlink(path.join(tree.hostRoot, 'node_modules'), path.join(root, 'node_modules'), 'dir');
		await mkdir(path.join(root, 'modules'));
		const queue = [name];
		for (const n of queue) {
			const dir = tree.modules.get(n)!;
			const to = path.join(root, 'modules', n);
			await copy(dir, to);
			if (existsSync(path.join(dir, 'node_modules'))) await symlink(path.join(dir, 'node_modules'), path.join(to, 'node_modules'), 'dir');
			else if (n === name && Object.keys((JSON.parse(await readFile(path.join(to, 'package.json'), 'utf8')) as {dependencies?: object}).dependencies ?? {}).length > 0) {
				log('Fetching its npm packages');
				await run('npm', [...NPM_INSTALL.slice(1), '--ignore-scripts'], {cwd: to, scrubEnv: true});
			}
			for (const dep of Object.keys((await readManifest(to)).dependencies)) if (tree.modules.has(dep) && !queue.includes(dep)) queue.push(dep);
		}
		const cwd = path.join(root, 'modules', name);
		// The tests get no part of yena's own data.
		const env = {YENA_DATA: '', YENA_HOME: '', YENA_HOST_STATE: ''};
		for (const [script, what] of [['typecheck', 'Its types do not hold'], ['test', 'Its tests fail']] as const) {
			await step(cwd, script, what, env);
			log(script === 'typecheck' ? 'Types: in order' : 'Tests: passed');
		}
	} finally {
		await rm(root, {recursive: true, force: true});
	}
}

const TAIL = 60;

async function step(cwd: string, script: string, what: string, env: Record<string, string>): Promise<void> {
	const lines: string[] = [];
	try {
		await run('npm', ['run', '-s', script], {cwd, scrubEnv: true, env, log: line => void lines.push(line.slice(2))});
	} catch {
		// The end of the output holds the failures and the counts.
		throw new Error(`${what}:\n${lines.slice(-TAIL).join('\n')}`);
	}
}
