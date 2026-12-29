import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {CommandContext, Logger} from '../../src/api.js';
import {createLinkCommand} from '../../src/link/command.js';
import {Pairings} from '../../src/link/pairing.js';
import {linkCodes} from '../../src/link/protocol/code.js';
import {LinkStore} from '../../src/link/store.js';

const noopLog: Logger = {error() {}, warn() {}, info() {}, debug() {}, addRedactor() {}, child: () => noopLog};

function setup(baseUrl = 'https://yena.example.com') {
	const dir = mkdtempSync(path.join(tmpdir(), 'link-cmd-'));
	const store = new LinkStore(path.join(dir, 'link'));
	const pairings = new Pairings();
	const forgotten: string[] = [];
	const cmd = createLinkCommand({store, pairings, baseUrl: () => baseUrl, log: noopLog, onForget: n => forgotten.push(n)});
	const out: string[] = [];
	const ctx = (extra: Partial<CommandContext> = {}): CommandContext => ({print: t => void out.push(t), clear() {}, exit() {}, ...extra});
	return {dir, store, pairings, cmd, out, ctx, forgotten, done: () => rmSync(dir, {recursive: true, force: true})};
}

test('the command runs in the service and is denied to assistants', () => {
	const {cmd, done} = setup();
	assert.equal(cmd.service, true);
	assert.equal(cmd.agent, 'deny');
	assert.ok(cmd.subcommands?.every(s => s.agent === 'deny'));
	done();
});

test('pair prints a code for this server, its key and the wss link address', async () => {
	const s = setup();
	await s.cmd.run(['pair', 'laptop'], s.ctx());
	const code = s.out.find(l => l.startsWith('YL1-'))!;
	const p = linkCodes.parse(code);
	assert.deepEqual(p.pub, s.store.serverKey().pub);
	assert.equal(p.url, 'wss://yena.example.com/ui');
	assert.equal(s.pairings.take(p.id)?.name, 'laptop');
	assert.ok(!s.out.some(l => /only on this machine/.test(l)));
	s.done();
});

test('pair picks device-<n> without a name and warns about a loopback address', async () => {
	const s = setup('http://127.0.0.1');
	s.store.add('device-1', Buffer.alloc(32, 1));
	await s.cmd.run(['pair'], s.ctx());
	assert.match(s.out[0] ?? '', /for device-2/);
	assert.ok(s.out.some(l => /only on this machine/.test(l)));
	s.done();
});

test('an assistant run, a run outside the service and bad names are refused', async () => {
	const s = setup();
	await assert.rejects(async () => s.cmd.run(['pair'], s.ctx({caller: 'claude'})), /only for you to run on the server/);
	await assert.rejects(async () => s.cmd.run(['devices'], s.ctx({confirm: async () => true})), /only for you/);
	await assert.rejects(async () => s.cmd.run(['pair'], s.ctx({headless: true})), /service is not running/);
	for (const sub of [['pair'], ['devices'], ['forget', 'x']]) await assert.rejects(async () => s.cmd.run(sub, s.ctx({origin: 'ui'})), /not from a paired yena app/, sub[0]);
	await assert.rejects(async () => s.cmd.run(['pair', 'Bad Name'], s.ctx()), (e: Error & {kind?: string}) => e.kind === 'usage');
	s.store.add('laptop', Buffer.alloc(32, 2));
	await assert.rejects(async () => s.cmd.run(['pair', 'laptop'], s.ctx()), /already paired/);
	await assert.rejects(async () => s.cmd.run(['nope'], s.ctx()), /Unknown subcommand/);
	assert.deepEqual(s.pairings.names(), [], 'no code was made');
	s.done();
});

test('devices lists names with six-word fingerprints and waiting codes; forget unpairs and disconnects', async () => {
	const s = setup();
	await s.cmd.run(['devices'], s.ctx({headless: true}));
	assert.match(s.out.join('\n'), /No device is paired/);
	s.store.add('laptop', Buffer.alloc(32, 3));
	s.pairings.create('desk');
	s.out.length = 0;
	await s.cmd.run(['devices'], s.ctx());
	assert.match(s.out[0] ?? '', /^laptop {2}(\S+ ){5}\S+ {2}paired \d{4}-\d\d-\d\d$/);
	assert.match(s.out[1] ?? '', /^desk {2}\(pairing code waiting\)$/);
	await s.cmd.run(['forget', 'laptop'], s.ctx());
	assert.deepEqual(s.forgotten, ['laptop']);
	assert.deepEqual(s.store.devices(), []);
	await assert.rejects(async () => s.cmd.run(['forget', 'laptop'], s.ctx()), /No paired device/);
	s.done();
});

test('without YENA_DATA the link says what it needs', async () => {
	const cmd = createLinkCommand({store: undefined, pairings: new Pairings(), baseUrl: () => 'http://127.0.0.1', log: noopLog});
	await assert.rejects(async () => cmd.run(['devices'], {print() {}, clear() {}, exit() {}}), /needs YENA_DATA/);
});
