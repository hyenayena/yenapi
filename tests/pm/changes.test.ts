import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {ChangeStore} from '../../src/pm/changes.js';

const lines = (...own: string[]) => ['one', 'two', 'three', 'four', 'five', 'six', 'seven', ...own].join('\n') + '\n';

async function setup() {
	const root = await mkdtemp(path.join(tmpdir(), 'yena-changes-'));
	const dir = path.join(root, 'module');
	await mkdir(path.join(dir, 'src'), {recursive: true});
	const put = (text: string) => writeFile(path.join(dir, 'src/a.ts'), text);
	await put(lines());
	const store = new ChangeStore(path.join(root, 'changes'));
	const m = {dir, manifest: {name: 'task', version: '1.0.0'}};
	let n = 0;
	const draft = async (...take: string[]) => {
		const folder = path.join(root, `draft-${++n}`);
		return {folder, ...(await store.start(m, folder, take))};
	};
	const running = async () => {
		const file = (await store.read(m))?.files.get('src/a.ts');
		return file === undefined ? undefined : readFile(file, 'utf8');
	};
	return {root, store, m, put, draft, running};
}

test('a replaced file keeps the change when the module changes other lines, and gives way when it changes the same ones', async () => {
	const {store, m, put, draft, running} = await setup();
	const {folder} = await draft('src/a.ts');
	await writeFile(path.join(folder, 'files/src/a.ts'), lines().replace('one', 'mine'));
	await store.put(m, folder);
	assert.equal(await running(), lines().replace('one', 'mine'));

	await put(lines('eight'));
	assert.equal(await running(), lines('eight').replace('one', 'mine'));

	await put(lines().replace('one', 'theirs'));
	assert.equal(await running(), undefined);
	assert.match((await store.read(m))!.problems.join(), /src\/a\.ts: the module changed the same lines/);
	// Back to the module as it was (an update taken back): nothing of the change is lost.
	await put(lines());
	assert.equal(await running(), lines().replace('one', 'mine'));
});

test('a conflict is settled in a new draft, and marks left in it are refused', async () => {
	const {store, m, put, draft, running} = await setup();
	const first = await draft('src/a.ts');
	await writeFile(path.join(first.folder, 'files/src/a.ts'), lines().replace('one', 'mine'));
	await store.put(m, first.folder);
	await put(lines().replace('one', 'theirs'));
	const {folder, conflicts} = await draft();
	assert.deepEqual(conflicts, ['src/a.ts']);
	await assert.rejects(store.put(m, folder), /conflict marks/);
	await writeFile(path.join(folder, 'files/src/a.ts'), lines().replace('one', 'mine and theirs'));
	await store.put(m, folder);
	assert.equal(await running(), lines().replace('one', 'mine and theirs'));
});

test('an unchanged copy replaces nothing, and only code of the module can be replaced', async () => {
	const {store, m, draft} = await setup();
	const {folder} = await draft('src/a.ts');
	await assert.rejects(store.put(m, folder), /changes nothing/);
	await mkdir(path.join(folder, 'files/bin'), {recursive: true});
	await writeFile(path.join(folder, 'files/bin/install'), 'x');
	await assert.rejects(store.put(m, folder), /only code in the module's src/);
	await assert.rejects(draft('../secret.ts'), /only code/);
	await assert.rejects(store.start({...m, manifest: {name: 'core', version: '1.0.0'}}, folder, []), /console itself/);
});

test('drop and back change places with the changes before', async () => {
	const {store, m, draft} = await setup();
	const {folder} = await draft();
	assert.ok(existsSync(path.join(folder, 'extend.ts')));
	await store.put(m, folder);
	assert.equal((await store.read(m))?.extend, true);
	await store.back('task');
	assert.equal(await store.read(m), undefined);
	await store.back('task');
	assert.equal((await store.read(m))?.extend, true);
	await store.drop('task');
	assert.equal(await store.read(m), undefined);
	await store.back('task');
	assert.equal((await store.read(m))?.extend, true);
});

test('an export carries the changes and an import brings them back', async () => {
	const a = await setup();
	const b = await setup();
	const {folder} = await a.draft('src/a.ts');
	await writeFile(path.join(folder, 'files/src/a.ts'), lines('mine'));
	await a.store.put(a.m, folder);
	await b.store.unpack('task', await a.store.pack('task'));
	assert.equal(await b.running(), lines('mine'));
});
