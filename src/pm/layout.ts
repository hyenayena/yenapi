import {existsSync, readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {MANIFEST_FIELDS, MANIFEST_FILE, type Manifest} from './manifest.js';

/**
 * The one layout of a module and its tools (its console commands). The template repository follows it, and `mod check`
 * holds every module to it. A module may differ: it is then reported as outside the guideline, with the reason its
 * yena.json gives under "deviations".
 */
export const TEMPLATE = 'module-template';

const REQUIRED = [
	'README.md', 'LICENSE', '.gitignore', '.yenarules', 'package.json', 'tsconfig.json', 'tests/tsconfig.json',
	'.github/workflows/ci.yml',
];
/** What may lie at the top of a module besides. */
const OPTIONAL = new Set(['.git', '.github', '.runtime', 'node_modules', MANIFEST_FILE, 'package-lock.json', 'src', 'tests', 'skills', 'docs', 'bin', 'assets', 'runtime']);
const ENTRY = 'src/index.ts';
const UI_ENTRY = 'src/ui/app.tsx';
export const COMMANDS = 'src/commands';
const TYPECHECK = 'tsc -p . && tsc -p tests';
const TEST = /^node --import tsx --test "tests\/\*\*\/\*\.test\.ts"( "tests\/\*\*\/\*\.test\.tsx")?$/;

/** The guideline's rules, by the names "deviations" uses. */
export const LAYOUT_RULES = {
	about: 'yena.json says what the module is: description, category and the host versions it runs on',
	files: 'the files every module has are there, with at least one test',
	folders: 'nothing else lies at the top of the module',
	entry: `the module starts in ${ENTRY}, its views in ${UI_ENTRY}`,
	commands: `the commands are defined in ${COMMANDS}.ts or ${COMMANDS}/`,
	scripts: 'package.json and tsconfig.json check and test it the same way as every module',
	skills: 'a module with commands has a skill in skills/<skill name>/SKILL.md whose description says when to use it',
} as const;
export type LayoutRule = keyof typeof LAYOUT_RULES;

export type LayoutProblem = {rule: LayoutRule; text: string};

function readJson(file: string): Record<string, unknown> | undefined {
	try {
		const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
		return typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

const hasTests = (dir: string): boolean =>
	existsSync(path.join(dir, 'tests')) && (readdirSync(path.join(dir, 'tests'), {recursive: true}) as string[]).some(f => /\.test\.tsx?$/.test(f));

export const hasCommandFile = (dir: string): boolean => existsSync(path.join(dir, `${COMMANDS}.ts`)) || existsSync(path.join(dir, COMMANDS));

/** Where the module leaves the guideline, from its files alone. */
export function layoutProblems(dir: string, manifest: Manifest, skills: readonly {name: string; description: string; file: string}[]): LayoutProblem[] {
	const out: LayoutProblem[] = [];
	const add = (rule: LayoutRule, text: string) => out.push({rule, text});

	for (const key of ['description', 'category', 'host'] as const) if (manifest[key] === undefined) add('about', `${MANIFEST_FILE} has no "${key}"`);
	for (const key of Object.keys(readJson(path.join(dir, MANIFEST_FILE)) ?? {})) if (!MANIFEST_FIELDS.has(key)) add('about', `${MANIFEST_FILE}: yena does not know "${key}"`);

	for (const file of REQUIRED) if (!existsSync(path.join(dir, file))) add('files', `${file} is missing`);
	if (!hasTests(dir)) add('files', 'there is no test (tests/<name>.test.ts)');

	const known = new Set(REQUIRED.map(f => f.split('/')[0]));
	for (const entry of readdirSync(dir).sort()) if (!known.has(entry) && !OPTIONAL.has(entry)) add('folders', `${entry} is not a part of the layout`);

	if (manifest.runtime !== 'node' || manifest.entry !== ENTRY) add('entry', `"runtime" is not "node" with "entry" ${ENTRY}`);
	if (manifest.ui !== undefined && manifest.ui !== UI_ENTRY) add('entry', `"ui" is not ${UI_ENTRY}`);

	const pkg = readJson(path.join(dir, 'package.json'));
	const scripts = (pkg?.['scripts'] ?? {}) as Record<string, unknown>;
	if (pkg) {
		if (pkg['name'] !== manifest.name || pkg['type'] !== 'module' || pkg['private'] !== true) add('scripts', `package.json is not {"name": "${manifest.name}", "private": true, "type": "module"}`);
		if (scripts['typecheck'] !== TYPECHECK) add('scripts', `package.json: "typecheck" is not ${TYPECHECK}`);
		if (typeof scripts['test'] !== 'string' || !TEST.test(scripts['test'])) add('scripts', 'package.json: "test" is not node --import tsx --test "tests/**/*.test.ts"');
	}
	const tsconfig = readJson(path.join(dir, 'tests/tsconfig.json'));
	if (tsconfig && tsconfig['extends'] !== '../tsconfig.json') add('scripts', 'tests/tsconfig.json does not extend ../tsconfig.json');
	// tsconfig.json may hold comments.
	const base = path.join(dir, 'tsconfig.json');
	if (existsSync(base) && !/"extends":\s*"\.\.\/\.\.\/tsconfig\.json"/.test(readFileSync(base, 'utf8'))) add('scripts', 'tsconfig.json does not extend ../../tsconfig.json');

	if (skills.length === 0 && hasCommandFile(dir)) add('skills', 'no skill teaches a model to use its commands');
	for (const s of skills) {
		const at = path.relative(dir, s.file).split(path.sep).join('/');
		if (at !== `skills/${s.name}/SKILL.md`) add('skills', `the skill "${s.name}" is in ${at}, not skills/${s.name}/SKILL.md`);
		if (!/\bUse\b/.test(s.description)) add('skills', `the description of the skill "${s.name}" does not say when to use it ("Use when …")`);
	}
	return out;
}
