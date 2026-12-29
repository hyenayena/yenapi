import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, realpath, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {CommandContext} from '../../src/api.js';
import {setActivator} from '../../src/pm/activate.js';
import {ChangeStore} from '../../src/pm/changes.js';
import {modCommand} from '../../src/pm/command.js';
import {withWork} from '../../src/pm/work-command.js';

async function setup() {
	const root = await realpath(await mkdtemp(path.join(tmpdir(), 'yena-work-')));
	const put = async (rel: string, text: string) => {
		await mkdir(path.dirname(path.join(root, rel)), {recursive: true});
		await writeFile(path.join(root, rel), text);
	};
	await put('template/yena.json', JSON.stringify({name: 'module-template', version: '0.1.0', description: 'What it does'}));
	await put('template/README.md', '# module-template\n\nWhat it does.\n');
	await put('template/skills/module-template/SKILL.md', 'name: module-template\n');
	await put('task/yena.json', JSON.stringify({name: 'task', version: '1.0.0'}));
	await put('task/src/a.ts', 'export const a = 1;\n');
	await mkdir(path.join(root, 'work/isolated'), {recursive: true});
	await mkdir(path.join(root, 'work/other'), {recursive: true});
	const command = withWork(modCommand, {
		changes: new ChangeStore(path.join(root, 'changes')),
		tree: async () => ({hostRoot: root, modules: new Map([['task', path.join(root, 'task')]])}),
		live: async () => undefined,
		off: new Map(),
		writable: async () => [path.join(root, 'work/isolated')],
	});
	const run = async (args: string[], ctx: Partial<CommandContext> = {}) => {
		const lines: string[] = [];
		await command.run(args, {print: text => void lines.push(text), clear: () => {}, exit: () => {}, ...ctx});
		return lines.join('\n');
	};
	const at = (rel: string) => path.join(root, rel);
	return {run, at, put};
}

test('mod new makes a module of its own name from the template', async () => {
	const {run, at} = await setup();
	await run(['new', 'weather', at('work/other/weather'), '--template', at('template'), '--about', 'Shows', 'the', '"weather"']);
	const read = (rel: string) => readFile(at(`work/other/weather/${rel}`), 'utf8');
	assert.equal(await read('README.md'), '# weather\n\nShows the "weather".\n');
	assert.deepEqual(JSON.parse(await read('yena.json')), {name: 'weather', version: '0.1.0', description: 'Shows the "weather"'});
	assert.equal(await read('skills/weather/SKILL.md'), 'name: weather\n');
	await assert.rejects(run(['new', 'weather', at('work/other/weather'), '--template', at('template')]), /is there already/);
	await assert.rejects(run(['new', 'Bad', at('work/other/bad'), '--template', at('template')]), /cannot be a module's name/);
	await assert.rejects(run(['new', 'task', at('work/other/task'), '--template', at('template')]), /installed already/);
	await assert.rejects(run(['new', 'x', './x']), /not a full path/);
});

test('an assistant works by itself in the isolated projects only, a link out of them included', async () => {
	const {run, at} = await setup();
	const asked: string[] = [];
	const model = (answer: boolean) => ({caller: 'yena', confirm: async (q: string) => (asked.push(q), answer)});
	await run(['changes', 'start', 'task', at('work/isolated/ch')], model(false));
	assert.deepEqual(asked, []);
	await assert.rejects(run(['changes', 'start', 'task', at('work/other/ch')], model(false)), /did not allow/);
	assert.equal(existsSync(at('work/other/ch')), false);
	await symlink(at('work/other'), at('work/isolated/out'));
	await assert.rejects(run(['changes', 'start', 'task', at('work/isolated/out/ch')], model(false)), /did not allow/);
	await run(['changes', 'start', 'task', at('work/other/ch')], model(true));
	assert.equal(asked.length, 3);
});

test('mod check for an assistant reads no file through a link', async () => {
	const {run, at, put} = await setup();
	await put('secret', 'key-1234');
	await mkdir(at('work/isolated/m'));
	await symlink(at('secret'), at('work/isolated/m/yena.json'));
	await assert.rejects(run(['check', at('work/isolated/m')], {caller: 'yena', confirm: async () => false}), (err: Error) => /is a link/.test(err.message) && !/key-/.test(err.message));
});

test('mod check fails on errors, one line for each', async () => {
	const {run, put} = await setup();
	await put('task/src/b.ts', 'try {} catch {}\n');
	const lines: string[] = [];
	await assert.rejects(run(['check', 'task'], {print: text => void lines.push(text)}), /1 error in task/);
	assert.equal(lines.filter(l => l.startsWith('task: error: ')).length, 1);
	await assert.rejects(run(['check', 'nothing']), /not installed/);
});

test('changes that do not load give way to those before', async () => {
	const {run, at, put} = await setup();
	let broken = false;
	setActivator({
		reload: async (_names, _log, strict) => {
			if (strict && broken) throw new Error('boom');
		},
		check: async () => {},
		restart: () => {},
	});
	try {
		await run(['changes', 'start', 'task', at('work/other/ch'), 'src/a.ts']);
		await put('work/other/ch/files/src/a.ts', 'export const a = 2;\n');
		await run(['changes', 'apply', 'task', at('work/other/ch')]);
		assert.match(await run(['changes', 'list']), /files: src\/a\.ts/);
		broken = true;
		await put('work/other/ch/files/src/a.ts', 'export const a = 3;\n');
		await assert.rejects(run(['changes', 'apply', 'task', at('work/other/ch')]), /boom/);
		assert.equal(await readFile(at('changes/task/files/src/a.ts'), 'utf8'), 'export const a = 2;\n');
		broken = false;
		await run(['changes', 'drop', 'task']);
		assert.equal(await run(['changes', 'list']), 'No changes to any module');
	} finally {
		setActivator(undefined);
	}
});
