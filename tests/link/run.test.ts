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

/** Starts one run whose command calls `body` with the dialog, and returns what it resolves to. */
function dialogRun(body: (d: import('../../src/api.js').Dialog) => Promise<unknown>) {
	const result: {value?: unknown; error?: unknown; done: boolean} = {done: false};
	const t = setup(async (_line, io) => {
		try {
			result.value = await body(io.dialog!);
		} catch (err) {
			result.error = err;
			throw err;
		} finally {
			result.done = true;
		}
	});
	t.ch.handlers.run!({t: 'run', id: 'r', line: 'x'}, t.s);
	return {...t, result};
}

test('ask: the app gets the question and its yes or no comes back to the command', async () => {
	const r = dialogRun(d => d.ask('Delete it?'));
	await tick();
	assert.deepEqual(r.sent[0], {t: 'ask', id: 'r', q: 'q1', question: 'Delete it?'});
	assert.throws(() => r.ch.handlers.answer!({t: 'answer', id: 'r', q: 'q1', yes: 'yes'}, r.s), ProtocolError);
	assert.throws(() => r.ch.handlers.reply!({t: 'reply', id: 'r', q: 'q1', value: 'x'}, r.s), /another kind/);
	r.ch.handlers.answer!({t: 'answer', id: 'r', q: 'q1', yes: true}, r.s);
	await tick();
	assert.equal(r.result.value, true);
	r.ch.handlers.answer!({t: 'answer', id: 'r', q: 'q1', yes: false}, r.s);
});

test('prompt: text, a typed confirmation, a choice; cancel gives undefined', async () => {
	const r = dialogRun(async d => [
		await d.prompt({kind: 'text', label: 'Name', initial: 'a'}),
		await d.prompt({kind: 'typed', label: 'Type reset', expect: 'reset'}),
		await d.prompt({kind: 'choice', label: 'Pick', choices: ['x', 'y']}),
		await d.prompt({kind: 'text', label: 'Again'}),
	]);
	await tick();
	assert.deepEqual(r.sent[0], {t: 'prompt', id: 'r', q: 'q1', kind: 'text', label: 'Name', initial: 'a'});
	r.ch.handlers.reply!({t: 'reply', id: 'r', q: 'q1', value: 'bob'}, r.s);
	await tick();
	r.ch.handlers.reply!({t: 'reply', id: 'r', q: 'q2', value: 'nope'}, r.s);
	await tick();
	assert.throws(() => r.ch.handlers.reply!({t: 'reply', id: 'r', q: 'q3', value: 'z'}, r.s), /not one of the choices/);
	r.ch.handlers.reply!({t: 'reply', id: 'r', q: 'q3', value: 'y'}, r.s);
	await tick();
	assert.throws(() => r.ch.handlers.reply!({t: 'reply', id: 'r', q: 'q4'}, r.s), /value or cancel/);
	r.ch.handlers.reply!({t: 'reply', id: 'r', q: 'q4', cancel: true}, r.s);
	await tick();
	assert.deepEqual(r.result.value, ['bob', undefined, 'y', undefined]);
});

test('a secret prompt carries no initial value, takes only an unkept reply, and ends the run when the app reconnects', async () => {
	const r = dialogRun(d => d.prompt({kind: 'secret', label: 'Token', initial: 'leak'}));
	await tick();
	assert.deepEqual(r.sent[0], {t: 'prompt', id: 'r', q: 'q1', kind: 'secret', label: 'Token'});
	assert.throws(() => r.ch.handlers.reply!({t: 'reply', id: 'r', q: 'q1', value: 's3cret'}, r.s, {nb: false}), /must be nb/);
	r.ch.onAttach(r.s);
	await tick();
	assert.equal((r.result.error as Error).message, 'The connection dropped while the secret was on its way; run the command again');
	assert.deepEqual(r.sent.at(-1), {t: 'done', id: 'r', error: {message: 'The connection dropped while the secret was on its way; run the command again', kind: 'failed'}});
	const ok = dialogRun(d => d.prompt({kind: 'secret', label: 'Token'}));
	await tick();
	ok.ch.handlers.reply!({t: 'reply', id: 'r', q: 'q1', value: 's3cret'}, ok.s, {nb: true});
	await tick();
	assert.equal(ok.result.value, 's3cret');
});

test('edit: the text goes in pieces, the edited text comes back whole; at most 1 MiB', async () => {
	const text = 'line\n'.repeat(30_000);
	const r = dialogRun(d => d.edit('notes.md', text));
	await tick();
	const parts = r.sent.filter(m => m.t === 'edit');
	assert.ok(parts.length > 1);
	assert.equal(parts.map(m => m.text).join(''), text);
	assert.equal(parts[0]?.name, 'notes.md');
	r.ch.handlers.edited!({t: 'edited', id: 'r', q: 'q1', text: 'new ', more: true}, r.s);
	r.ch.handlers.edited!({t: 'edited', id: 'r', q: 'q1', text: 'text'}, r.s);
	await tick();
	assert.equal(r.result.value, 'new text');
	const bad = dialogRun(d => d.edit('../x', 'a'));
	await tick();
	assert.match(String((bad.result.error as Error).message), /file name/);
});

test('view: the app shows it until the user leaves; its data goes in pieces; the app\'s error ends it', async () => {
	const data = {provider: 'claude', req: {origin: 'user', fresh: true}, send: 'x'.repeat(100_000)};
	const result: {value?: unknown; error?: unknown} = {};
	const t = setup(async (_line, io) => {
		try {
			result.value = await io.view!({kind: 'chat', data});
			await io.view!({kind: 'chat', data: {provider: 'x'}});
		} catch (err) {
			result.error = err;
		}
	});
	t.ch.handlers.run!({t: 'run', id: 'r', line: 'chat'}, t.s);
	await tick();
	const parts = t.sent.filter(m => m.t === 'view');
	assert.ok(parts.length > 1);
	assert.ok(parts.every(m => m.kind === 'chat' && m.q === 'q1'));
	assert.deepEqual(JSON.parse(parts.map(m => m.data).join('')), data);
	assert.throws(() => t.ch.handlers.reply!({t: 'reply', id: 'r', q: 'q1', value: 'x'}, t.s), /another kind/);
	assert.throws(() => t.ch.handlers.viewed!({t: 'viewed', id: 'r', q: 'q1', error: 5}, t.s), ProtocolError);
	t.ch.handlers.viewed!({t: 'viewed', id: 'r', q: 'q1'}, t.s);
	await tick();
	assert.equal(result.value, undefined);
	assert.equal(result.error, undefined);
	t.ch.handlers.viewed!({t: 'viewed', id: 'r', q: 'q2', error: 'This app has no view'}, t.s);
	await tick();
	assert.equal((result.error as unknown as Error).message, 'This app has no view');

	const bad = setup(async (_line, io) => {
		await assert.rejects(io.view!({kind: 'gallery' as 'chat', data: {}}), /a kind \(chat or module\)/);
		await assert.rejects(io.view!({kind: 'chat', data: {big: 'x'.repeat(1024 * 1024)}}), /at most 1 MiB/);
	});
	bad.ch.handlers.run!({t: 'run', id: 'r', line: 'x'}, bad.s);
	await tick();
	assert.ok(bad.sent.some(m => m.t === 'done' && m.error === undefined));
});

test('cancelling the run ends its open question; a fresh session asks again', async () => {
	const r = dialogRun(d => d.ask('Sure?'));
	await tick();
	const next = fakeSession();
	r.swap(next.s);
	r.ch.onFresh(next.s);
	assert.deepEqual(next.sent, [{t: 'run.lost', id: 'r'}, {t: 'ask', id: 'r', q: 'q1', question: 'Sure?'}]);
	r.ch.handlers.cancel!({t: 'cancel', id: 'r'}, r.s);
	await tick();
	assert.match(String((r.result.error as Error).message), /cancelled/);
});

test('output full of control characters still fits: pieces are measured as JSON, escapes included', async () => {
	const {chunks, jsonBytes} = await import('../../src/link/channels/run.js');
	const {MAX_PLAINTEXT} = await import('../../src/link/noise/transport.js');
	const text = '\x00\x1b'.repeat(40_000) + 'end';
	const parts = chunks(text);
	assert.equal(parts.join(''), text);
	assert.ok(parts.length > 5);
	for (const p of parts) assert.ok(Buffer.byteLength(JSON.stringify({t: 'print', id: 'r1', text: p, seq: 999_999})) <= MAX_PLAINTEXT);
	assert.equal(jsonBytes('a"\n'), 5);
	const t = setup(async (_line, io) => io.print(text));
	t.ch.handlers.run!({t: 'run', id: 'big', line: 'x'}, t.s);
	await tick();
	assert.equal(t.sent.at(-1)?.t, 'done');
	assert.equal(t.sent.at(-1)?.error, undefined, 'the run did not fail on a message too large');
	assert.equal(t.sent.filter(m => m.t === 'print').map(m => m.text).join(''), text);
});

test('a run the secret scanner stopped ends at once as blocked; its later output goes nowhere; a blocked run line never starts', async () => {
	let print: ((t: string) => void) | undefined;
	let finish: (() => void) | undefined;
	const t = setup((_line, io) => new Promise<void>(r => ((print = io.print), (finish = r))));
	t.ch.handlers.run!({t: 'run', id: 'r', line: 'x'}, t.s);
	await tick();
	assert.equal(t.ch.blocked(t.s.device, {t: 'print', id: 'r'}, 'anthropic-key'), true);
	print!('more');
	finish!();
	await tick();
	assert.deepEqual(
		t.sent.map(m => [m.t, (m.error as {kind?: string} | undefined)?.kind]),
		[['done', 'blocked']],
	);
	assert.equal(t.ch.blocked(t.s.device, {t: 'run', id: 'r9', line: 'k'}, 'aws-access-key'), true);
	assert.match(String((t.sent.at(-1)?.error as {message: string}).message), /aws-access-key/);
	assert.equal(t.ch.blocked(t.s.device, {t: 'catalog.list', id: 'c1'}, 'x'), false);
});
