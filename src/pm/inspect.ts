import {readdirSync, readFileSync, realpathSync} from 'node:fs';
import path from 'node:path';
import type {Command} from '../api.js';
import {silentPlaces} from '../log/silent.js';
import {boundaryProblems, type ModuleTree} from './boundaries.js';
import {hasCommandFile, LAYOUT_RULES, layoutProblems, type LayoutProblem} from './layout.js';
import {readManifest, type Manifest} from './manifest.js';
import {missingCommands, readModuleSkills} from './skills.js';

/**
 * `error`: the module breaks a rule the others rely on. `outside`: it works, but differs from the guideline.
 * `declared`: the same, with a reason in its yena.json.
 */
export type Finding = {level: 'error' | 'outside' | 'declared'; text: string};

export type Live = {
	/** Every command yena has now. */
	commands: readonly Command[];
	/** Those of one module; undefined for one that does not run. */
	of: (module: string) => readonly Command[] | undefined;
	/** core's check of a command's descriptions, usage and options. */
	docs?: (command: Command) => string[];
};

function codeFiles(dir: string): string[] {
	const src = path.join(dir, 'src');
	return (readdirSync(src, {recursive: true}) as string[]).filter(f => /\.tsx?$/.test(f) && !f.split(path.sep).includes('node_modules')).map(f => path.join(src, f));
}

/** A module that does not run yet has its commands only in its code. */
const definesCommand = (code: string, name: string): boolean => new RegExp(`\\bname:\\s*['"\`]${name}['"\`]`).test(code);

/** Everything yena can tell about a module without running it, and about its commands when it runs (`live`). */
export async function inspectModule(tree: ModuleTree, name: string, live?: Live): Promise<Finding[]> {
	const out: Finding[] = [];
	const error = (text: string) => out.push({level: 'error', text});
	const dir = realpathSync(tree.modules.get(name)!);
	let manifest: Manifest;
	try {
		manifest = await readManifest(dir);
	} catch (err) {
		return [{level: 'error', text: (err as Error).message}];
	}

	const code: string[] = [];
	try {
		for (const file of codeFiles(dir)) {
			const text = readFileSync(file, 'utf8');
			code.push(text);
			for (const p of silentPlaces(text)) error(`${path.relative(dir, file)}:${p.line} drops a failure: log it, or say why not in a comment that starts with "quiet:"`);
		}
	} catch (err) {
		error(`its code cannot be read: ${(err as Error).message}`);
	}
	for (const p of boundaryProblems(tree, [name])) error(p.text.startsWith(`${name}/`) ? p.text.slice(name.length + 1) : p.text);

	const {skills, problems} = await readModuleSkills(dir, manifest.skills);
	for (const p of problems) error(p);
	const own = live?.of(name);
	if (live) {
		for (const s of skills) {
			const missing = missingCommands(s, live.commands).filter(c => own !== undefined || !code.some(text => definesCommand(text, c)));
			if (missing.length > 0) error(`the skill "${s.name}" names commands that are not here: ${missing.join(', ')}`);
		}
		for (const c of own ?? []) for (const p of live.docs?.(c) ?? []) error(`command ${p}`);
	}

	const outside: LayoutProblem[] = layoutProblems(dir, manifest, skills);
	if (own !== undefined && own.length > 0 && !hasCommandFile(dir)) outside.push({rule: 'commands', text: 'its commands are not in src/commands.ts or src/commands/'});
	const reasons = manifest.deviations ?? {};
	for (const p of outside) {
		const reason = Object.hasOwn(reasons, p.rule) ? reasons[p.rule] : undefined;
		out.push(reason === undefined ? {level: 'outside', text: `${p.text} (rule "${p.rule}")`} : {level: 'declared', text: `${p.text} (rule "${p.rule}": ${reason})`});
	}
	for (const rule of Object.keys(reasons)) {
		if (!Object.hasOwn(LAYOUT_RULES, rule)) error(`"deviations" names a rule that does not exist: ${rule} (there are ${Object.keys(LAYOUT_RULES).join(', ')})`);
		else if (rule !== 'commands' && !outside.some(p => p.rule === rule)) out.push({level: 'outside', text: `"deviations" explains the rule "${rule}", which the module keeps`});
	}
	return out;
}
