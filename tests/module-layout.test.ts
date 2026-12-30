import assert from 'node:assert/strict';
import {existsSync, readdirSync} from 'node:fs';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {Command} from '../src/api.js';
import {inspectModule, type Live} from '../src/pm/inspect.js';
import {readManifest} from '../src/pm/manifest.js';
import {readModuleSkills} from '../src/pm/skills.js';

const root = path.resolve(import.meta.dirname, '..');
const modulesDir = path.join(root, 'modules');
const installed = (existsSync(modulesDir) ? readdirSync(modulesDir) : []).filter(n => existsSync(path.join(modulesDir, n, 'yena.json')));
const tree = {hostRoot: root, modules: new Map(installed.map(n => [n, path.join(modulesDir, n)]))};

for (const name of installed) {
	test(`the installed module ${name} keeps yena's rules and layout, or says why not`, async () => {
		const findings = await inspectModule(tree, name);
		assert.deepEqual(findings.filter(f => f.level !== 'declared').map(f => f.text), [], 'correct it, or give the reason in its yena.json under "deviations"');
	});
}

test('no two skills of the installed modules share a name', async () => {
	const owners = new Map<string, string>();
	for (const [name, dir] of tree.modules) {
		for (const s of (await readModuleSkills(dir, (await readManifest(dir)).skills)).skills) {
			assert.equal(owners.get(s.name), undefined, `${name} and ${owners.get(s.name)} both have a skill "${s.name}"`);
			owners.set(s.name, name);
		}
	}
});

const FILES: Record<string, string> = {
	'yena.json': JSON.stringify({name: 'demo', version: '1.0.0', description: 'd', category: 'io', host: '^0.11.7', runtime: 'node', entry: 'src/index.ts', skills: ['skills/demo/SKILL.md']}),
	'package.json': JSON.stringify({name: 'demo', private: true, type: 'module', scripts: {typecheck: 'tsc -p . && tsc -p tests', test: 'node --import tsx --test "tests/**/*.test.ts"'}}),
	'tsconfig.json': '{\n\t"extends": "../../tsconfig.json"\n}\n',
	'tests/tsconfig.json': '{"extends": "../tsconfig.json"}',
	'tests/demo.test.ts': '',
	'README.md': '', LICENSE: '', '.gitignore': '', '.yenarules': '', '.github/workflows/ci.yml': '',
	'src/index.ts': '',
	'src/commands.ts': "export const command = {name: 'demo'};\n",
	'skills/demo/SKILL.md': '---\nname: demo\ndescription: Do it. Use when asked.\ncommands: demo\n---\n\ntext\n',
};

async function inspect(change: Record<string, string | undefined>, live?: Live) {
	const dir = await mkdtemp(path.join(tmpdir(), 'yena-layout-'));
	for (const [rel, text] of Object.entries({...FILES, ...change})) {
		if (text === undefined) continue;
		await mkdir(path.dirname(path.join(dir, rel)), {recursive: true});
		await writeFile(path.join(dir, rel), text);
	}
	return (await inspectModule({hostRoot: root, modules: new Map([['demo', dir]])}, 'demo', live)).map(f => `${f.level}: ${f.text}`);
}
const manifest = (extra: object) => ({'yena.json': JSON.stringify({...JSON.parse(FILES['yena.json']!), ...extra})});

test('a module laid out as the guideline says has no findings', async () => {
	assert.deepEqual(await inspect({}), []);
});

test('what differs from the layout is outside the guideline, and stays named when the module gives the reason', async () => {
	assert.deepEqual(await inspect({'extra/a.txt': '', 'README.md': undefined}), [
		'outside: README.md is missing (rule "files")',
		'outside: extra is not a part of the layout (rule "folders")',
	]);
	assert.deepEqual(await inspect({...manifest({deviations: {folders: 'drawings'}}), 'extra/a.txt': ''}), ['declared: extra is not a part of the layout (rule "folders": drawings)']);
	assert.match((await inspect(manifest({deviations: {folders: 'drawings'}}))).join(), /^outside: "deviations" explains the rule "folders", which the module keeps$/);
	assert.match((await inspect(manifest({deviations: {what: 'x'}}))).join(), /^error: "deviations" names a rule that does not exist: what/);
	assert.match((await inspect(manifest({skils: []}))).join(), /yena does not know "skils"/);
});

test('broken rules are errors, which no reason excuses', async () => {
	const found = await inspect({'src/index.ts': "import {x} from '../../../src/api.js';\ntry {\n\tx();\n} catch {}\n", ...manifest({skills: ['skills/gone/SKILL.md']})});
	assert.match(found.join('\n'), /error: src\/index\.ts:4 drops a failure/);
	assert.match(found.join('\n'), /error: src\/index\.ts: .*imports host values/);
	assert.match(found.join('\n'), /error: skills\/gone\/SKILL\.md: there is no such file/);
	assert.match((await inspect({'yena.json': '{'})).join(), /^error: yena\.json is not valid JSON/);
});

test('the commands a skill names have to exist: among yena\'s, or in the code of a module that does not run yet', async () => {
	const live: Live = {commands: [], of: () => undefined};
	assert.deepEqual(await inspect({}, live), []);
	assert.deepEqual(await inspect({'src/commands.ts': ''}, live), ['error: the skill "demo" names commands that are not here: demo']);
	const other: Command = {name: 'other', description: '', run: () => {}};
	assert.deepEqual(await inspect({}, {commands: [other], of: () => [other], docs: c => [`${c.name}: no description`]}), [
		'error: the skill "demo" names commands that are not here: demo',
		'error: command other: no description',
	]);
});
