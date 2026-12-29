import {existsSync, realpathSync} from 'node:fs';
import {readdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import type {Command, CommandContext, Subcommand} from '../api.js';
import {usageError} from '../usage-error.js';
import {activate, activateOld} from './activate.js';
import type {ModuleTree} from './boundaries.js';
import type {Changes, ChangeStore} from './changes.js';
import {inspectModule, type Live} from './inspect.js';
import {readManifest} from './manifest.js';
import {newModule, testModule} from './new-module.js';
import {escapes} from './paths.js';

const FOLDER = {name: 'folder', description: 'Its full path'};
const WHICH = {name: 'which', description: 'The name of an installed module, or the full path of the folder of one'};
const MODULE = {name: 'module', description: 'An installed module'};

const newSub: Subcommand = {
	name: 'new',
	usage: 'mod new <name> <folder> [--about <text>] [--template <source>]',
	description: "Start a module of your own from yena's template",
	args: [{name: 'name', description: "The module's name"}, {name: 'folder', description: 'The folder to make, by its full path'}],
	options: [
		{name: '--about', value: '<text>', description: 'What it does, in one sentence; one word or the rest of the line, so it comes last'},
		{name: '--template', value: '<source>', description: 'Another template: any source mod install takes'},
	],
	notes: [
		'The folder holds a small working module: its command, data, skill and tests. Change them, then mod check and mod test it.',
		'It does not run in yena until mod install <folder>. To share it, push the folder to a repository of yours; others install it as owner/repo.',
		'An assistant is asked about only outside the isolated projects',
	],
	agent: 'safe',
};
const checkSub: Subcommand = {
	name: 'check',
	usage: 'mod check [which…]',
	description: "Hold modules to yena's rules and layout, without running them",
	args: [{...WHICH, description: `${WHICH.description} (none: every installed module)`, repeatable: true}],
	notes: [
		'Errors make it fail. What only differs from the layout is told as outside the guideline; a reason goes in yena.json under "deviations".',
		'An assistant is asked about only outside the isolated projects',
	],
	agent: 'safe',
};
const testSub: Subcommand = {
	name: 'test',
	usage: 'mod test <which>',
	description: "Check a module's types and run its tests",
	args: [WHICH],
	notes: ["The tests are the module's code and run with yena's rights, in a copy of the module beside the modules it depends on"],
	agent: 'confirm',
};
const changesSub: Subcommand = {
	name: 'changes',
	usage: 'mod changes <what>',
	description: 'Your own changes to installed modules, which updates leave alone',
	args: [{name: 'what', description: 'What to do; see the subcommands'}],
	notes: [
		'Changes lie outside the module: extend.ts adds to its commands or wraps them, skills/ adds or replaces skills, files/ replaces single files of its src/.',
		'After an update a replaced file is merged with the new one. Where both changed the same lines, or the changes do not load, the module runs without them and mod changes list says why.',
	],
	subcommands: [
		{name: 'list', usage: 'mod changes list', description: 'Show the changes and whether they take effect', agent: 'safe'},
		{
			name: 'start',
			usage: 'mod changes start <module> <folder> [file…]',
			description: 'Write the changes to a module into a new folder, to work on them',
			args: [MODULE, {...FOLDER, description: 'The folder to make, by its full path'}, {name: 'file', description: "A file of the module to replace, e.g. src/commands.ts", optional: true, repeatable: true}],
			agent: 'safe',
		},
		{name: 'apply', usage: 'mod changes apply <module> <folder>', description: "Put a folder's changes to work; if they do not load, those before stay", args: [MODULE, FOLDER], agent: 'confirm'},
		{name: 'drop', usage: 'mod changes drop <module>', description: 'Run the module without your changes', args: [MODULE], agent: 'confirm'},
		{name: 'back', usage: 'mod changes back <module>', description: 'Return to the changes there were before the last apply, drop or back', args: [MODULE], agent: 'confirm'},
	],
	agent: 'confirm',
};

export type WorkDeps = {
	changes: ChangeStore;
	/** The installed modules by the folder they run from. */
	tree: () => Promise<ModuleTree>;
	/** What runs in this process. */
	live: () => Promise<Live | undefined>;
	/** Changes that did not load in this process, and why. */
	off: ReadonlyMap<string, string>;
	/** The folders an assistant may write in. */
	writable: () => Promise<readonly string[]>;
};

const real = (p: string): string => {
	let at = path.resolve(p);
	const rest: string[] = [];
	while (!existsSync(at)) {
		rest.unshift(path.basename(at));
		at = path.dirname(at);
	}
	return path.join(realpathSync(at), ...rest);
};

/** What is read for an assistant is what lies in the folder: a link could name a file closed to it. */
async function noLinks(folder: string): Promise<void> {
	for (const e of await readdir(folder, {withFileTypes: true})) {
		if (e.isSymbolicLink() && e.name !== 'node_modules') throw new Error(`${path.join(folder, e.name)} is a link; a module has files of its own only`);
		if (e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git') await noLinks(path.join(folder, e.name));
	}
}

const isPath = (text: string): boolean => /^(\/|~\/|\.)/.test(text);

function fullPath(text: string | undefined, usage: string): string {
	if (text === undefined) throw usageError(`Usage: ${usage}`);
	const p = text.replace(/^~(?=\/)/, homedir());
	if (!path.isAbsolute(p)) throw usageError(`"${text}" is not a full path; it has to start with /`);
	return path.resolve(p);
}

/** The mod command with the work on modules: new, check, test and the user's changes. */
export function withWork(command: Command, deps: WorkDeps): Command {
	// An assistant works in the isolated projects by itself; any other folder is the user's to allow.
	async function allowed(ctx: CommandContext, folder: string, question: string): Promise<void> {
		if (ctx.caller === undefined) return;
		const target = real(folder);
		if ((await deps.writable()).some(w => !escapes(real(w), target))) return;
		if ((await ctx.confirm?.(question)) !== true) throw new Error(`${folder} is not in an isolated project, and the user did not allow it`);
	}

	/** An installed module, or the module in a folder, which stands in for the installed one of its name. */
	async function pick(which: string, ctx: CommandContext, question: (folder: string) => string): Promise<{tree: ModuleTree; name: string; installed: boolean}> {
		const tree = await deps.tree();
		if (!isPath(which)) {
			if (!tree.modules.has(which)) throw new Error(`Module "${which.slice(0, 64)}" is not installed. For a folder, write its full path`);
			return {tree, name: which, installed: true};
		}
		const folder = fullPath(which, '');
		await allowed(ctx, folder, question(folder));
		if (ctx.caller !== undefined) await noLinks(folder);
		const {name} = await readManifest(folder);
		return {tree: {...tree, modules: new Map([...tree.modules, [name, folder]])}, name, installed: false};
	}

	async function check(which: string[], ctx: CommandContext): Promise<void> {
		const targets = which.length > 0 ? which : [...(await deps.tree()).modules.keys()].sort();
		const live = await deps.live();
		let errors = 0;
		let outside = 0;
		for (const w of targets) {
			const {tree, name, installed} = await pick(w, ctx, folder => `Read the module in ${folder} to check it?`);
			// A folder's module does not run: its commands are known from its code only.
			const findings = await inspectModule(tree, name, live && !installed ? {...live, of: () => undefined} : live);
			for (const f of findings) {
				if (f.level === 'error') errors++;
				else outside++;
				ctx.print(`${name}: ${f.level === 'error' ? 'error' : f.level === 'declared' ? 'outside the guideline, on purpose' : 'outside the guideline'}: ${f.text}`);
			}
		}
		if (errors > 0) throw new Error(`${errors} ${errors === 1 ? 'error' : 'errors'} in ${targets.length === 1 ? targets[0] : 'the modules'}`);
		ctx.print(`In order: ${targets.length === 1 ? targets[0] : `${targets.length} modules`}${outside > 0 ? `, ${outside} outside the guideline` : ''}`);
	}

	const installed = async (name: string | undefined, usage: string) => {
		if (name === undefined) throw usageError(`Usage: ${usage}`);
		const dir = (await deps.tree()).modules.get(name);
		if (dir === undefined) throw new Error(`Module "${name.slice(0, 64)}" is not installed`);
		return {dir, manifest: await readManifest(dir)};
	};

	/** Loads the module with the changes as they are now; when that fails, `undo` brings the earlier ones back. */
	async function load(name: string, ctx: CommandContext, undo: () => Promise<void>): Promise<void> {
		try {
			if ((await activate([name], ctx.print, true)) === 'off') ctx.print('yena does not run now; the changes load when it starts');
		} catch (err) {
			await undo();
			await activateOld([name], ctx.print, 'The changes did not load; going back to those before.');
			throw err;
		}
	}

	const describe = (c: Changes): string =>
		[c.extend && 'extends its commands', c.skills.length > 0 && `skills: ${c.skills.map(s => s.name).join(', ')}`, c.files.size > 0 && `files: ${[...c.files.keys()].join(', ')}`].filter(Boolean).join('; ') || 'nothing in effect';

	async function changes([sub, ...args]: string[], ctx: CommandContext): Promise<void> {
		const {changes: store} = deps;
		const [name, folder, ...files] = args;
		switch (sub) {
			case 'list': {
				const {modules} = await deps.tree();
				const names = await store.names();
				if (names.length === 0) return ctx.print('No changes to any module');
				for (const n of names) {
					const dir = modules.get(n);
					if (dir === undefined) {
						ctx.print(`${n}: the module is not installed`);
						continue;
					}
					const manifest = await readManifest(dir);
					const c = await store.read({dir, manifest});
					if (!c) continue;
					const off = deps.off.get(n);
					ctx.print(`${n} ${manifest.version} (made for ${c.madeFor}): ${off === undefined ? describe(c) : `off: ${off}`}`);
					for (const p of c.problems) ctx.print(`${n}: ${p}`);
				}
				return;
			}
			case 'start': {
				const usage = 'mod changes start <module> <folder> [file…]';
				const m = await installed(name, usage);
				const to = fullPath(folder, usage);
				await allowed(ctx, to, `Write the changes to ${name} into ${to}?`);
				if (existsSync(to)) throw new Error(`${to} is there already; name a folder that is not`);
				const {conflicts} = await store.start(m, to, files);
				ctx.print(`Written to ${to}. Put them to work with: mod changes apply ${name} ${to}`);
				for (const f of conflicts) ctx.print(`files/${f}: the module changed the same lines; keep the right ones between the <<<<<<< and >>>>>>> marks`);
				return;
			}
			case 'apply': {
				const usage = 'mod changes apply <module> <folder>';
				const m = await installed(name, usage);
				await store.put(m, real(fullPath(folder, usage)));
				await load(name!, ctx, () => store.back(name!));
				return ctx.print(`Changes to ${name} are in effect`);
			}
			case 'drop':
			case 'back': {
				if (name === undefined) throw usageError(`Usage: mod changes ${sub} <module>`);
				await store[sub](name);
				if ((await deps.tree()).modules.has(name)) await load(name, ctx, () => store.back(name));
				return ctx.print(sub === 'drop' ? `${name} runs without your changes; mod changes back ${name} returns them` : `The earlier changes to ${name} are back`);
			}
			default:
				throw usageError('Usage: mod changes list|start|apply|drop|back. See mod help changes');
		}
	}

	async function create(args: string[], ctx: CommandContext): Promise<void> {
		const words: string[] = [];
		let about: string | undefined;
		let template: string | undefined;
		for (let i = 0; i < args.length; i++) {
			if (args[i] === '--template') template = args[++i];
			else if (args[i] === '--about') {
				about = args.slice(i + 1).join(' ').trim();
				break;
			} else if (args[i]!.startsWith('-')) throw usageError(`Unknown option "${args[i]}". See mod help new`);
			else words.push(args[i]!);
		}
		const [name, where] = words;
		const folder = fullPath(where, newSub.usage);
		if (words.length > 2) throw usageError(`Usage: ${newSub.usage}`);
		if ((await deps.tree()).modules.has(name!)) throw new Error(`A module "${name}" is installed already; to change it, see mod help changes`);
		await allowed(ctx, folder, `Make a new module "${name}" in ${folder}?`);
		// The template's code comes to this machine from there: a model may take only yena's own by itself.
		if (template !== undefined && ctx.caller !== undefined && (await ctx.confirm?.(`Make the module from the template ${template}?`)) !== true) throw new Error('The user did not allow this template');
		await newModule({name: name!, folder, ...(about && {description: about}), ...(template !== undefined && {template})}, ctx.print);
		ctx.print(`Made ${name} in ${folder}. Next: change it, mod check ${folder}, mod test ${folder}, then mod install ${folder}`);
	}

	const added = [newSub, checkSub, testSub, changesSub];
	return {
		...command,
		subcommands: [...(command.subcommands ?? []), ...added],
		run: async (args, ctx) => {
			const [sub, ...rest] = args;
			if (!added.some(s => s.name === sub) || rest.some(a => a === '--help' || a === '-h')) return command.run(args, ctx);
			if (sub === 'new') return create(rest, ctx);
			if (sub === 'check') return check(rest, ctx);
			if (sub === 'changes') return changes(rest, ctx);
			if (rest.length !== 1) throw usageError(`Usage: ${testSub.usage}`);
			const {tree, name} = await pick(rest[0]!, ctx, folder => `Run the tests of the module in ${folder}?`);
			return testModule(tree, name, ctx.print);
		},
	};
}
