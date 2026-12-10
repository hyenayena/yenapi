import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {LinkStore} from '../../src/link/store.js';
import {Pairings} from '../../src/link/pairing.js';

const temp = () => mkdtempSync(path.join(tmpdir(), 'link-store-'));

test('the server key is made once, kept private and read back the same', () => {
	const base = temp();
	const dir = path.join(base, 'link');
	const a = new LinkStore(dir).serverKey();
	assert.equal(statSync(dir).mode & 0o777, 0o700);
	assert.equal(statSync(path.join(dir, 'server-key.json')).mode & 0o777, 0o600);
	const b = new LinkStore(dir).serverKey();
	assert.deepEqual(b.pub, a.pub);
	assert.equal(JSON.stringify(a.priv), '"[secret]"');
	writeFileSync(path.join(dir, 'server-key.json'), '{"v":1,"priv":"short"}');
	assert.throws(() => new LinkStore(dir).serverKey(), /damaged/);
	rmSync(base, {recursive: true, force: true});
});

test('a symlinked key or device list is refused', () => {
	const base = temp();
	const dir = path.join(base, 'link');
	mkdirSync(dir);
	writeFileSync(path.join(base, 'elsewhere.json'), '{"v":1,"devices":[]}');
	symlinkSync(path.join(base, 'elsewhere.json'), path.join(dir, 'devices.json'));
	assert.throws(() => new LinkStore(dir).devices(), /not a plain file/);
	rmSync(base, {recursive: true, force: true});
});

test('devices: add, find by key, refuse duplicates and bad names, remove, mark seen', () => {
	const base = temp();
	const s = new LinkStore(path.join(base, 'link'));
	const key = Buffer.alloc(32, 5);
	s.add('laptop', key, new Date('2026-12-10T10:00:00Z'));
	assert.equal(s.byKey(key)?.name, 'laptop');
	assert.throws(() => s.add('laptop', Buffer.alloc(32, 6)), /already paired/);
	assert.throws(() => s.add('desk', key), /under another name/);
	assert.throws(() => s.add('Bad Name', Buffer.alloc(32, 7)), /device name/);
	s.seen('laptop', new Date('2026-12-10T11:00:00Z'));
	assert.equal(s.devices()[0]?.lastSeen, '2026-12-10T11:00:00.000Z');
	assert.equal(statSync(path.join(base, 'link', 'devices.json')).mode & 0o777, 0o600);
	assert.doesNotMatch(readFileSync(path.join(base, 'link', 'devices.json'), 'utf8'), /priv/);
	assert.equal(s.remove('laptop'), true);
	assert.equal(s.remove('laptop'), false);
	assert.equal(s.byKey(key), undefined);
	rmSync(base, {recursive: true, force: true});
});

test('a pairing code works once and expires after 10 minutes', () => {
	let now = 0;
	const p = new Pairings(() => now);
	const a = p.create('laptop');
	assert.throws(() => p.create('laptop'), /already waiting/);
	assert.equal(p.take(a.id)?.name, 'laptop');
	assert.equal(p.take(a.id), undefined, 'single use');
	const b = p.create('desk');
	now += 10 * 60_000;
	assert.equal(p.take(b.id), undefined, 'expired');
	for (let i = 0; i < 6; i++) p.create(`d${i}`);
	assert.deepEqual(p.names(), ['d2', 'd3', 'd4', 'd5'], 'at most four wait');
});
