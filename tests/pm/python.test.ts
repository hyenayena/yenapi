import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {parseManifest} from '../../src/pm/manifest.js';
import {dropUnusedPython, modulePython, requirementsProblem} from '../../src/pm/python.js';

/** Stands for python3: makes the environment's folder and notes what ran. */
function fakePython(opts: {pipFails?: boolean} = {}) {
	const ran: string[] = [];
	const exec = async (cmd: string, args: string[]) => {
		ran.push([path.basename(cmd), ...args].join(' '));
		if (args[0] === '-c') return '3.12.1\n';
		if (args[1] === 'venv') {
			const bin = path.join(args.at(-1)!, 'bin');
			await mkdir(bin, {recursive: true});
			await writeFile(path.join(bin, 'python'), '');
		}
		if (args[1] === 'pip' && opts.pipFails) throw new Error('no such version');
		return '';
	};
	return {ran, exec};
}
const fresh = () => mkdtemp(path.join(tmpdir(), 'yena-py-'));

test('a module names Python libraries only at exact versions', () => {
	assert.equal(requirementsProblem(['numpy==2.3.1', 'rich[jupyter]==14.0.0']), undefined);
	for (const bad of ['numpy', 'numpy>=2', '--index-url=x', 'x @ https://a/b.whl', 'a==1 b==2', 'a==1\n-r x', 5]) {
		assert.match(requirementsProblem([bad]) ?? '', /exact version/, String(bad));
	}
	assert.match(requirementsProblem([]) ?? '', /list/);
	const m = (python: unknown) => JSON.stringify({name: 'a', version: '1.0.0', python});
	assert.deepEqual(parseManifest(m(['numpy==2.3.1'])).python, ['numpy==2.3.1']);
	assert.throws(() => parseManifest(m(['numpy'])), /exact version/);
});

test('an environment is made once; other libraries get another one and the old one stays', async () => {
	const dir = await fresh();
	const {ran, exec} = fakePython();
	const one = await modulePython('m', ['a==1', 'b==2'], {dir, exec});
	const count = ran.length;
	assert.equal(await modulePython('m', ['b==2', 'a==1'], {dir, exec}), one);
	assert.equal(ran.length, count + 1, 'only the version is asked again');
	const two = await modulePython('m', ['a==2'], {dir, exec});
	assert.notEqual(two, one);
	assert.ok(existsSync(one) && existsSync(two));
	await dropUnusedPython(dir, new Set([two]));
	assert.ok(!existsSync(one) && existsSync(two));
});

test('libraries that do not install leave nothing behind', async () => {
	const dir = await fresh();
	await assert.rejects(modulePython('m', ['a==9'], {dir, exec: fakePython({pipFails: true}).exec}), /no such version/);
	assert.deepEqual(await readdir(dir), []);
});
