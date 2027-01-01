import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readdir, readFile, realpath, writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {beforeEach, test} from 'node:test';

const home = await realpath(await mkdtemp(path.join(tmpdir(), 'yena-activate-')));
process.env.YENA_HOME = home;
process.env.YENA_DATA = path.join(home, 'data');
const {install, remove} = await import('../../src/pm/manager.js');
const {confirmPending, pauseTrial, startPending} = await import('../../src/pm/pending.js');
const {needsRestart, setActivator} = await import('../../src/pm/activate.js');

const overlay = path.join(home, 'data', 'host', 'modules');
const versionOf = async (name: string) => (JSON.parse(await readFile(path.join(overlay, name, 'yena.json'), 'utf8')) as {version: string}).version;
const locked = async (name: string) => (JSON.parse(await readFile(path.join(home, 'data', 'host', 'yenapi-modules.json'), 'utf8')) as {modules: Record<string, {version: string}>}).modules[name]?.version;
async function source(name: string, version: string) {
	const dir = path.join(home, 'src', `${name}-${version}`);
	await mkdir(dir, {recursive: true});
	await writeFile(path.join(dir, 'yena.json'), JSON.stringify({name, version}));
	return dir;
}

let calls: string[] = [];
let lines: string[] = [];
const log = (l: string) => void lines.push(l);
/** A service that runs what is on disk, except the versions it cannot load. */
const service = (over: {broken?: string; restart?: boolean; badCheck?: boolean} = {}) =>
	setActivator({
		reload: async names => {
			for (const n of names) {
				const v = existsSync(path.join(overlay, n)) ? await versionOf(n) : 'gone';
				calls.push(`reload ${n} ${v}`);
				if (over.restart) throw needsRestart('core');
				if (v === over.broken) throw new Error(`${n} did not load: broken`);
			}
		},
		check: async names => {
			calls.push(`check ${names.join(' ')}`);
			if (over.badCheck) throw new Error('did not start');
		},
		restart: () => void calls.push('restart'),
	});
beforeEach(() => {
	calls = [];
	lines = [];
});

test('installing, updating and removing a module changes the running service without a restart', async () => {
	service();
	await install([await source('hot', '1.0.0')], log);
	await install([await source('hot', '1.1.0')], log);
	await remove(['hot'], log);
	assert.deepEqual(calls, ['reload hot 1.0.0', 'reload hot 1.1.0', 'reload hot gone']);
});

test('a new version that does not load goes back to the one before, on disk, in the lock and in the service', async () => {
	service({broken: '2.0.0'});
	await install([await source('back', '1.0.0')], log);
	calls = [];
	await assert.rejects(install([await source('back', '2.0.0')], log), /back did not load: broken/);
	assert.deepEqual(calls, ['reload back 2.0.0', 'reload back 1.0.0']);
	assert.equal(await versionOf('back'), '1.0.0');
	assert.equal(await locked('back'), '1.0.0');
	assert.ok(lines.some(l => /going back to the one before/.test(l)));

	calls = [];
	await assert.rejects(install([await source('first', '2.0.0')], log), /first did not load/);
	assert.ok(!existsSync(path.join(overlay, 'first')), 'a first install that does not load leaves nothing');
});

test('a module that needs a restart starts apart first; the service restarts only when that worked', async () => {
	service({restart: true});
	await install([await source('deep', '1.0.0')], log);
	assert.deepEqual(calls, ['reload deep 1.0.0', 'check deep', 'restart']);
	service({restart: true, badCheck: true});
	calls = [];
	await assert.rejects(install([await source('deep', '2.0.0')], log), /did not start/);
	assert.ok(!calls.includes('restart'));
	assert.equal(await versionOf('deep'), '1.0.0');
});

const backups = async () => (await readdir(overlay)).filter(n => n.startsWith('.backup-'));

test('a service that ends with the new modules goes back to the ones before at its next start', async () => {
	await confirmPending();
	service();
	await install([await source('root', '1.0.0')], log);
	service({restart: true});
	await install([await source('root', '2.0.0')], log);
	assert.equal((await backups()).length, 1, 'the old copy is kept over the restart');
	assert.deepEqual(await startPending(), {watch: true, back: []});
	pauseTrial();
	assert.equal((await startPending()).watch, true, 'a stop that was asked for is no failure');
	await install([await source('root', '3.0.0')], log);
	assert.equal((await startPending()).watch, true);
	const {watch, back} = await startPending();
	assert.equal(watch, false);
	assert.deepEqual(back.map(m => `${m.name} ${m.version}`), ['root 3.0.0']);
	assert.equal(await versionOf('root'), '1.0.0', 'the one that ran last, not the untried one between');
	assert.equal(await locked('root'), '1.0.0');
	assert.deepEqual(await backups(), []);
	assert.deepEqual(await startPending(), {watch: false, back: []});
});

test('a first install that the service did not run with goes away; a confirmed one stays', async () => {
	service({restart: true});
	await install([await source('fresh', '1.0.0')], log);
	await startPending();
	await startPending();
	assert.ok(!existsSync(path.join(overlay, 'fresh')));
	assert.equal(await locked('fresh'), undefined);
	await install([await source('root', '2.0.0')], log);
	await startPending();
	await confirmPending();
	assert.deepEqual(await backups(), []);
	assert.deepEqual(await startPending(), {watch: false, back: []});
	assert.equal(await versionOf('root'), '2.0.0');
});

test('without a service only the files change', async () => {
	setActivator(undefined);
	await install([await source('off', '1.0.0')], log);
	assert.equal(await versionOf('off'), '1.0.0');
});
