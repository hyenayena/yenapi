import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, mkdirSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {writeFileAtomic, writeFileAtomicSync} from '../../src/kit.js';

const dir = mkdtempSync(path.join(tmpdir(), 'yena-files-'));
after(() => rmSync(dir, {recursive: true, force: true}));

for (const [name, write] of [['async', writeFileAtomic], ['sync', async (...a: Parameters<typeof writeFileAtomicSync>) => writeFileAtomicSync(...a)]] as const) {
	test(`${name}: makes the folder, replaces the file whole, keeps it private, leaves nothing beside it`, async () => {
		const file = path.join(dir, name, 'a', 'x.json');
		await write(file, 'one');
		await write(file, 'two');
		assert.equal(readFileSync(file, 'utf8'), 'two');
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
		assert.deepEqual(readdirSync(path.dirname(file)), ['x.json']);
		await write(file, 'three', {mode: 0o640});
		assert.equal(statSync(file).mode & 0o777, 0o640);
	});

	test(`${name}: a write that fails says so and leaves nothing beside`, async () => {
		const taken = path.join(dir, name, 'taken');
		mkdirSync(path.join(taken, 'full'), {recursive: true});
		await assert.rejects(async () => write(taken, 'x'));
		assert.ok(existsSync(path.join(taken, 'full')));
		assert.deepEqual(readdirSync(path.dirname(taken)).filter(n => n.endsWith('.tmp')), []);
	});
}

test('many writers at once: the file is one of the texts, whole', async () => {
	const file = path.join(dir, 'race.json');
	const texts = Array.from({length: 20}, (_, i) => String(i).repeat(5000));
	await Promise.all(texts.map(t => writeFileAtomic(file, t)));
	assert.ok(texts.includes(readFileSync(file, 'utf8')));
});
