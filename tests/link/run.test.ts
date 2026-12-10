import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {LineIo, LineRunner, Logger} from '../../src/api.js';
import {chunks, createRunChannel, MAX_RUNS} from '../../src/link/channels/run.js';
import {LinkSession, ProtocolError, type Message} from '../../src/link/session.js';

const noopLog: Logger = {error() {}, warn() {}, info() {}, debug() {}, addRedactor() {}, child: () => noopLog};

/** A session that records what it would send. */
function fakeSession(device = 'laptop') {
	const sent: Message[] = [];
	const s = new LinkSession(device, {version: '0', log: noopLog, now: Date.now, handlerFor: () => undefined});
	s.send = (m: Message) => void sent.push(m);
	return {s, sent};
}

const tick = () => new Promise(r => setTimeout(r, 10));

function setup(runner: LineRunner | undefined) {
	const {s, sent} = fakeSession();
	let current = s;
	const ch = createRunChannel({session: () => current, runner: () => runner, log: noopLog});
	return {ch, s, sent, swap: (n: LinkSession) => void (current = n)};
}

test('a line runs; its prints, styled blocks and clipboard come back with the run id, then done', async () => {
	const lines: string[] = [];
	const {ch, s, sent} = setup(async (line, io) => {
		lines.push(line);
		io.print('hello');
		io.printStyled([{kind: 'line', spans: []} as never]);
		io.copyToClipboard?.('clip');
	});
	ch.handlers.run!({t: 'run', id: 'r1', line: 'mod list'}, s);
	await tick();
	assert.deepEqual(lines, ['mod list']);
	assert.deepEqual(sent, [
		{t: 'print', id: 'r1', text: 'hello'},
		{t: 'styled', id: 'r1', blocks: [{kind: 'line', spans: []}]},
		{t: 'clipboard', id: 'r1', text: 'clip'},
		{t: 'done', id: 'r1'},
	]);
	assert.deepEqual(ch.active('laptop'), []);
});

test('an error ends the run with its message and kind; exit code 2 is a usage error', async () => {
	const {ch, s, sent} = setup(async line => {
		if (line === 'a') throw Object.assign(new Error('nope'), {kind: 'not-found'});
		throw Object.assign(new Error('Unknown command: b'), {exitCode: 2});
	});
	ch.handlers.run!({t: 'run', id: 'a', line: 'a'}, s);
	ch.handlers.run!({t: 'run', id: 'b', line: 'b'}, s);
	await tick();
	assert.deepEqual(sent, [
		{t: 'done', id: 'a', error: {message: 'nope', kind: 'not-found'}},
		{t: 'done', id: 'b', error: {message: 'Unknown command: b', kind: 'usage'}},
	]);
});

test('cancel aborts the run signal; a bad or reused id is a protocol error', async () => {
	let io: LineIo | undefined;
	const {ch, s} = setup(async (_line, i) => {
		io = i;
		await new Promise(r => i.signal.addEventListener('abort', r));
	});
	ch.handlers.run!({t: 'run', id: 'x', line: 'wait'}, s);
	await tick();
	assert.throws(() => ch.handlers.run!({t: 'run', id: 'x', line: 'again'}, s), ProtocolError);
	assert.throws(() => ch.handlers.run!({t: 'run', id: 'bad id', line: 'a'}, s), ProtocolError);
	assert.throws(() => ch.handlers.run!({t: 'run', id: 'y', line: 'a', extra: 1}, s), ProtocolError);
	assert.throws(() => ch.handlers.cancel!({t: 'cancel'}, s), ProtocolError);
	ch.handlers.cancel!({t: 'cancel', id: 'x'}, s);
	assert.equal(io?.signal.aborted, true);
});

test('at most 16 runs at once; without the runner the service says it is starting', async () => {
	const {ch, s, sent} = setup(() => new Promise(() => {}));
	for (let i = 0; i < MAX_RUNS; i++) ch.handlers.run!({t: 'run', id: `r${i}`, line: 'wait'}, s);
	ch.handlers.run!({t: 'run', id: 'over', line: 'wait'}, s);
	assert.deepEqual(sent.at(-1), {t: 'done', id: 'over', error: {message: `At most ${MAX_RUNS} commands run at once; wait for one to end`, kind: 'limit'}});
	const none = setup(undefined);
	none.ch.handlers.run!({t: 'run', id: 'a', line: 'x'}, none.s);
	assert.match(String((none.sent[0]?.error as {message: string}).message), /still starting/);
});

test('after a fresh session a run still going is announced lost, and its output goes to the new session', async () => {
	let io: LineIo | undefined;
	const {ch, s, swap} = setup(async (_l, i) => {
		io = i;
		await new Promise(() => {});
	});
	ch.handlers.run!({t: 'run', id: 'long', line: 'x'}, s);
	await tick();
	const next = fakeSession();
	swap(next.s);
	ch.onFresh(next.s);
	io!.print('later');
	assert.deepEqual(next.sent, [{t: 'run.lost', id: 'long'}, {t: 'print', id: 'long', text: 'later'}]);
	ch.forget('laptop');
	assert.equal(io!.signal.aborted, true);
	assert.deepEqual(ch.active('laptop'), []);
});

test('long text is split into pieces that fit one message, on code point boundaries', () => {
	const text = '🐾'.repeat(30_000);
	const parts = chunks(text);
	assert.ok(parts.length > 1);
	assert.equal(parts.join(''), text);
	assert.ok(parts.every(p => Buffer.byteLength(p) <= 48 * 1024));
});

test('the catalog comes in parts that fit a message, the last without more', async () => {
	const {createCatalogChannel} = await import('../../src/link/channels/catalog.js');
	const {s, sent} = fakeSession();
	const commands = Array.from({length: 200}, (_, i) => ({name: `c${i}`, description: 'x'.repeat(1000)}));
	createCatalogChannel(() => () => commands).catalog!({t: 'catalog', id: 'k'}, s);
	assert.ok(sent.length > 1);
	assert.ok(sent.slice(0, -1).every(m => m.more === true) && !('more' in (sent.at(-1) as object)));
	assert.deepEqual(sent.flatMap(m => m.commands as object[]), commands);
	const none = fakeSession();
	createCatalogChannel(() => undefined).catalog!({t: 'catalog', id: 'k'}, none.s);
	assert.deepEqual(none.sent, [{t: 'catalog.list', id: 'k', commands: []}]);
	assert.throws(() => createCatalogChannel(() => undefined).catalog!({t: 'catalog', id: 'k', x: 1}, none.s), ProtocolError);
});
