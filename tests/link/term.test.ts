import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {CommandContext, Logger} from '../../src/api.js';
import {createTermChannel} from '../../src/link/channels/term.js';
import {spawnPty} from '../../src/link/pty/pty.js';
import {LinkSession, ProtocolError, type Message} from '../../src/link/session.js';
import {createTerminalCommand} from '../../src/link/terminal-command.js';

const noopLog: Logger = {error() {}, warn() {}, info() {}, debug() {}, addRedactor() {}, child: () => noopLog};

function fakeSession() {
	const sent: Message[] = [];
	const s = new LinkSession('laptop', {version: '0', log: noopLog, now: Date.now, handlerFor: () => undefined});
	s.send = (m: Message) => void sent.push(m);
	return {s, sent};
}

const until = async (cond: () => boolean, ms = 5000): Promise<void> => {
	const end = Date.now() + ms;
	while (!cond() && Date.now() < end) await new Promise(r => setTimeout(r, 10));
};

const screen = (sent: Message[]): string => sent.filter(m => m.t === 'term.out').map(m => Buffer.from(String(m.b64), 'base64').toString()).join('');

test('the helper runs a program in a real terminal of the given size, takes input and gives the exit code', async () => {
	const pty = spawnPty({command: 'sh', args: ['-c', 'stty size; [ -t 0 ] && echo tty; read x; echo got:$x; exit 3'], cols: 91, rows: 27});
	let out = '';
	pty.onData(d => (out += d.toString()));
	await until(() => out.includes('tty'));
	pty.write(Buffer.from('hello\r'));
	assert.deepEqual(await pty.exited, {code: 3});
	assert.match(out, /27 91/);
	assert.match(out, /got:hello/);
});

test('a resize reaches the program; a kill ends it with a signal', async () => {
	const pty = spawnPty({command: 'sh', args: ['-c', 'trap "stty size" WINCH; echo ready; while :; do sleep 0.05; done'], cols: 80, rows: 24});
	let out = '';
	pty.onData(d => (out += d.toString()));
	await until(() => out.includes('ready'));
	pty.resize(120, 40);
	await until(() => out.includes('40 120'));
	assert.match(out, /40 120/);
	pty.kill();
	assert.ok((await pty.exited).signal);
});

test('the channel opens a terminal in the app, waits for its size, relays both ways and reports the exit', async () => {
	const {s, sent} = fakeSession();
	const ch = createTermChannel({session: () => s, log: noopLog});
	const done = ch.open('laptop', {command: 'sh', args: ['-c', 'stty size; read x; echo said:$x']}, undefined, 'r7');
	await until(() => sent.length === 1);
	// The run that asked is named, so the app gives that run's view the terminal.
	assert.deepEqual(sent[0], {t: 'term', id: 't1', op: 'open', run: 'r7'});
	await assert.rejects(ch.open('laptop', {command: 'true'}), /already open/);
	ch.handlers['term.size']!({t: 'term.size', id: 't1', cols: 100, rows: 30}, s);
	await until(() => screen(sent).includes('30 100'));
	ch.handlers['term.in']!({t: 'term.in', id: 't1', b64: Buffer.from('hi\r').toString('base64')}, s);
	assert.deepEqual(await done, {code: 0});
	assert.match(screen(sent), /said:hi/);
	assert.deepEqual(sent.at(-1), {t: 'term.exit', id: 't1', code: 0});
	assert.throws(() => ch.handlers['term.size']!({t: 'term.size', id: 't1', cols: 0, rows: 5}, s), ProtocolError);
	assert.throws(() => ch.handlers['term.in']!({t: 'term.in', id: 't1', b64: '%%'}, s), ProtocolError);
});

test('term.close or a cancelled run ends the program; a fresh session gets term.lost', async () => {
	const {s, sent} = fakeSession();
	const ch = createTermChannel({session: () => s, log: noopLog});
	const a = ch.open('laptop', {command: 'sh', args: ['-c', 'while :; do sleep 0.05; done']});
	await until(() => sent.length === 1);
	ch.handlers['term.size']!({t: 'term.size', id: 't1', cols: 80, rows: 24}, s);
	await new Promise(r => setTimeout(r, 100));
	ch.onFresh(s);
	assert.deepEqual(sent.at(-1), {t: 'term.lost', id: 't1'});
	ch.handlers['term.close']!({t: 'term.close', id: 't1'}, s);
	assert.ok((await a).signal);
	const controller = new AbortController();
	const b = ch.open('laptop', {command: 'sh', args: ['-c', 'while :; do sleep 0.05; done']}, controller.signal);
	await until(() => sent.some(m => m.id === 't2'));
	ch.handlers['term.size']!({t: 'term.size', id: 't2', cols: 80, rows: 24}, s);
	await new Promise(r => setTimeout(r, 100));
	controller.abort();
	assert.ok((await b).signal);
});

test('the terminal command needs the app, and never runs for an assistant', async () => {
	const cmd = createTerminalCommand(() => 'sh');
	const base: CommandContext = {print() {}, clear() {}, exit() {}};
	await assert.rejects(Promise.resolve(cmd.run([], base)), /works in the yena app/);
	await assert.rejects(Promise.resolve(cmd.run([], {...base, caller: 'claude', terminal: async () => ({code: 0})})), /never for an assistant/);
	const specs: unknown[] = [];
	await cmd.run([], {...base, terminal: async spec => (specs.push(spec), {code: 0})});
	assert.deepEqual((specs[0] as {command: string; args: string[]}).command, 'sh');
	assert.equal(cmd.agent, 'deny');
});

test('a program whose app stays away past the keep time is ended', async () => {
	const {s, sent} = fakeSession();
	let connected = true;
	Object.defineProperty(s, 'connected', {get: () => connected});
	let now = 0;
	const {AWAY_MS} = await import('../../src/link/channels/term.js');
	const ch = createTermChannel({session: () => s, log: noopLog, now: () => now});
	const run = ch.open('laptop', {command: 'sh', args: ['-c', 'while :; do sleep 0.05; done']});
	await until(() => sent.length === 1);
	ch.handlers['term.size']!({t: 'term.size', id: 't1', cols: 80, rows: 24}, s);
	await new Promise(r => setTimeout(r, 100));
	connected = false;
	ch.sweep();
	now += AWAY_MS - 1;
	ch.sweep();
	now += 2;
	ch.sweep();
	assert.ok((await run).signal);
});
