import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, test} from 'node:test';
import type {Logger} from '../../src/api.js';
import {createLinkEndpoint} from '../../src/link/endpoint.js';
import {HandshakeState} from '../../src/kit/noise/handshake-state.js';
import {CONNECT_PROTOCOL} from '../../src/link/protocol/hello.js';
import {generateKeyPair} from '../../src/kit/noise/primitives.js';
import {Transport} from '../../src/kit/noise/transport.js';
import {Pairings} from '../../src/link/pairing.js';
import {buildHello, prologue} from '../../src/link/protocol/hello.js';
import {LinkSession, LinkSessions, SESSION_LIMITS, type Message} from '../../src/link/session.js';
import {LinkStore} from '../../src/link/store.js';
import {TestSocket} from './client.js';

const SCAN = (JSON.parse(readFileSync(new URL('../../protocol/vectors.json', import.meta.url), 'utf8')) as {scanner: {hits: {parts: string[]; pattern: string}[]; misses: string[]}}).scanner;
const SECRET = (SCAN.hits.find(h => h.pattern === 'anthropic-key') as {parts: string[]}).parts.join('');
const noopLog: Logger = {error() {}, warn() {}, info() {}, debug() {}, addRedactor() {}, child: () => noopLog};
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanup.splice(0)) c();
});

async function setup() {
	const dir = mkdtempSync(path.join(tmpdir(), 'link-session-'));
	const store = new LinkStore(path.join(dir, 'link'));
	const ui = generateKeyPair();
	store.add('laptop', ui.pub);
	const fresh: string[] = [];
	const got: Message[] = [];
	const blocked: {t: string; pattern: string; dir: string}[] = [];
	const sessions = new LinkSessions({
		version: '0.1.0',
		log: noopLog,
		handlerFor: t =>
			t === 'echo'
				? (m, s) => (got.push(m), s.send({t: 'echo.r', text: m.text}))
				: t === 'leak'
					? (m, s) => (got.push(m), s.send({t: String(m.as), id: 'r1', ...(m.as === 'term.out' ? {b64: Buffer.from(SECRET).toString('base64')} : {text: SECRET})}))
					: t === 'reply'
						? m => void got.push(m)
						: undefined,
		onBlocked: (_s, m, pattern, dir) => void blocked.push({t: m.t, pattern, dir}),
		onFresh: s => void fresh.push(s.id),
		stillPaired: auth => store.byKey(auth.transport.remoteStatic)?.name === auth.device,
	});
	const endpoint = createLinkEndpoint({store, pairings: new Pairings(), log: noopLog, clientAddress: req => req.socket.remoteAddress ?? '', onAuthenticated: (auth, ws) => sessions.accept(auth, ws)});
	const http = createServer();
	http.on('upgrade', (req, socket, head) => endpoint.handle(req, socket, head));
	await new Promise<void>(r => http.listen(0, '127.0.0.1', r));
	const port = (http.address() as {port: number}).port;
	cleanup.push(() => {
		http.closeAllConnections();
		http.close();
		rmSync(dir, {recursive: true, force: true});
	});
	return {store, ui, port, sessions, fresh, got, blocked};
}

/** The ui side of a connection: handshake, then JSON messages over the transport. */
class Ui {
	seq = 0;
	constructor(
		readonly ws: TestSocket,
		readonly t: Transport,
	) {}

	static async connect(s: Awaited<ReturnType<typeof setup>>): Promise<Ui> {
		const ws = await TestSocket.open(s.port);
		assert.ok(ws instanceof TestSocket);
		cleanup.push(() => ws.destroy());
		const hello = buildHello('connect');
		ws.send(hello);
		const v = (await ws.next()) as Buffer;
		const hs = new HandshakeState({protocol: CONNECT_PROTOCOL, initiator: true, prologue: prologue(hello, v[0] as number), staticKey: s.ui.priv, remoteStatic: s.store.serverKey().pub});
		ws.send(hs.writeMessage(Buffer.alloc(0)));
		hs.readMessage((await ws.next()) as Buffer);
		const [send, recv] = hs.split();
		return new Ui(ws, new Transport(send, recv, Buffer.alloc(32)));
	}

	raw(m: object): void {
		this.ws.send(this.t.encrypt(Buffer.from(JSON.stringify(m))));
	}

	hello(extra: object = {}): void {
		this.raw({t: 'hello', ui: '0.1.0', platform: 'macos', arch: 'aarch64', ...extra});
	}

	send(m: object): void {
		this.raw({...m, seq: ++this.seq});
	}

	async next(): Promise<Record<string, unknown> | undefined> {
		const b = await this.ws.next();
		return b ? (JSON.parse(this.t.decrypt(b).toString()) as Record<string, unknown>) : undefined;
	}

	/** The next message that is not an ack. */
	async message(): Promise<Record<string, unknown> | undefined> {
		for (;;) {
			const m = await this.next();
			if (!m || m.t !== 'ack') return m;
		}
	}
}

test('a fresh session: welcome, numbered messages both ways, the channel handler gets them without seq', async () => {
	const s = await setup();
	const ui = await Ui.connect(s);
	ui.hello();
	const w = await ui.message();
	assert.equal(w?.t, 'welcome');
	assert.equal(w?.resumed, false);
	assert.match(String(w?.session), /^[0-9a-f]{32}$/);
	assert.equal(s.fresh.length, 1);
	ui.send({t: 'echo', text: 'hi'});
	assert.deepEqual(await ui.message(), {t: 'echo.r', text: 'hi', seq: 1});
	assert.deepEqual(s.got, [{t: 'echo', text: 'hi'}]);
	assert.deepEqual(await ui.next(), {t: 'ack', seq: 1}, 'acknowledged within a second');
});

test('a seq out of order, an unknown type or a bad hello closes with 4003', async () => {
	const s = await setup();
	const a = await Ui.connect(s);
	a.hello();
	await a.message();
	a.raw({t: 'echo', text: 'x', seq: 2});
	assert.equal(await a.ws.waitClose(), 4003);
	const b = await Ui.connect(s);
	b.hello();
	await b.message();
	b.send({t: 'nope'});
	assert.equal(await b.ws.waitClose(), 4003);
	const c = await Ui.connect(s);
	c.hello({extra: 1});
	assert.equal(await c.ws.waitClose(), 4003);
});

test('a resume gets again what the ui did not acknowledge, and what was sent while it was away', async () => {
	const s = await setup();
	const a = await Ui.connect(s);
	a.hello();
	const w = await a.message();
	for (const text of ['1', '2', '3']) a.send({t: 'echo', text});
	for (let i = 0; i < 3; i++) await a.message();
	a.raw({t: 'ack', seq: 1});
	await new Promise(r => setTimeout(r, 50));
	a.ws.destroy();
	await new Promise(r => setTimeout(r, 50));
	s.sessions.get('laptop')?.send({t: 'echo.r', text: 'while away'});
	const b = await Ui.connect(s);
	b.hello({session: w?.session, acked: 1});
	const w2 = await b.message();
	assert.deepEqual({resumed: w2?.resumed, session: w2?.session, acked: w2?.acked}, {resumed: true, session: w?.session, acked: 3});
	const again = [await b.message(), await b.message(), await b.message()];
	assert.deepEqual(again.map(m => [m?.seq, m?.text]), [[2, '2'], [3, '3'], [4, 'while away']]);
	b.seq = 3;
	b.send({t: 'echo', text: '4'});
	assert.deepEqual(await b.message(), {t: 'echo.r', text: '4', seq: 5});
	assert.equal(s.fresh.length, 1, 'still the first session');
});

test('an unknown session or an acked past what was sent starts fresh; nb messages are never sent again', async () => {
	const s = await setup();
	const a = await Ui.connect(s);
	a.hello();
	const w = await a.message();
	s.sessions.get('laptop')?.send({t: 'secret'}, {nb: true});
	assert.deepEqual(await a.message(), {t: 'secret', nb: true});
	a.ws.destroy();
	await new Promise(r => setTimeout(r, 50));
	const b = await Ui.connect(s);
	b.hello({session: w?.session, acked: 0});
	assert.equal((await b.message())?.resumed, true);
	b.raw({t: 'ack', seq: 0});
	b.ws.destroy();
	await new Promise(r => setTimeout(r, 50));
	const c = await Ui.connect(s);
	c.hello({session: w?.session, acked: 7});
	assert.equal((await c.message())?.resumed, false);
	const d = await Ui.connect(s);
	d.hello({session: 'f'.repeat(32), acked: 0});
	assert.equal((await d.message())?.resumed, false);
	assert.equal(await c.ws.waitClose(), 4004, 'the new connection replaced it');
	assert.equal(s.fresh.length, 3);
});

test('forget closes the connection with 4005 and drops the session', async () => {
	const s = await setup();
	const a = await Ui.connect(s);
	a.hello();
	await a.message();
	s.sessions.forget('laptop');
	assert.equal(await a.ws.waitClose(), 4005);
	assert.equal(s.sessions.get('laptop'), undefined);
});

test('the kept messages are bounded by time and size: past them a resume is not possible', () => {
	let now = 0;
	const session = new LinkSession('laptop', {version: '0.1.0', log: noopLog, now: () => now, handlerFor: () => undefined});
	session.send({t: 'x'});
	assert.equal(session.canResume(0), true);
	now += SESSION_LIMITS.keepMs + 1;
	session.send({t: 'y'});
	assert.equal(session.canResume(0), false, 'seq 1 was dropped after 5 minutes');
	assert.equal(session.canResume(1), true);
	const big = 'z'.repeat(60_000);
	for (let i = 0; i < 80; i++) session.send({t: 'big', big});
	assert.equal(session.canResume(1), false, 'over 4 MiB the oldest go');
	assert.throws(() => session.send({t: 'huge', big: 'z'.repeat(70_000)}), /larger than one Noise message/);
});

test('a device forgotten while its connection was in the handshake is closed after its hello', async () => {
	const s = await setup();
	const a = await Ui.connect(s);
	s.store.remove('laptop');
	a.hello();
	assert.equal(await a.ws.waitClose(), 4005);
	assert.equal(s.sessions.get('laptop'), undefined);
});

test('a peer cannot queue more than the inbox holds before the session reads it', async () => {
	const {Inbox, INBOX_MAX_ITEMS} = await import('../../src/kit/ws/inbox.js');
	let events: {onMessage(b: Buffer): void} | undefined;
	const closed: number[] = [];
	const ws: {listen(e: typeof events): void; close(c: number): void} = {listen: (e: typeof events) => void (events = e), close: (c: number) => void closed.push(c)};
	const inbox = new Inbox(ws as never);
	for (let i = 0; i < INBOX_MAX_ITEMS; i++) events!.onMessage(Buffer.alloc(10));
	assert.deepEqual(closed, []);
	events!.onMessage(Buffer.alloc(10));
	assert.deepEqual(closed, [1008], 'one more item');
	const other = new Inbox({...ws} as never);
	events!.onMessage(Buffer.alloc(200 * 1024));
	events!.onMessage(Buffer.alloc(100 * 1024));
	assert.deepEqual(closed, [1008, 1008], 'over 256 KiB');
	assert.equal((await other.next(Date.now() + 10))?.length, 200 * 1024);
	assert.equal((await inbox.next(Date.now() + 10))?.length, 10);
});

test('the scanner vectors: every hit is found with its pattern id, no miss is', async () => {
	const {scanText} = await import('../../src/kit/secrets.js');
	for (const h of SCAN.hits) assert.equal(scanText(`x ${h.parts.join('')} y`), h.pattern, h.pattern);
	for (const m of SCAN.misses) assert.equal(scanText(m), undefined, m);
});

test('the secret scanner: a secret in or out stops the message, also split in two; a secret reply and terminal output pass', async () => {
	const s = await setup();
	const ui = await Ui.connect(s);
	ui.hello();
	await ui.message();
	const [a, b] = [SECRET.slice(0, 12), SECRET.slice(12)];
	ui.send({t: 'echo', text: `key ${SECRET}`});
	ui.send({t: 'echo', text: `x ${a}`});
	ui.send({t: 'echo', text: b});
	ui.send({t: 'leak', as: 'print'});
	ui.send({t: 'leak', as: 'term.out'});
	ui.raw({t: 'reply', id: 'r1', q: 'q1', value: SECRET, nb: true});
	const seen = await ui.message();
	assert.equal(seen?.t, 'echo.r', 'the clean first half was echoed');
	assert.equal((await ui.message())?.t, 'term.out', 'terminal output is not scanned');
	await new Promise(r => setTimeout(r, 100));
	assert.deepEqual(s.blocked, [
		{t: 'echo', pattern: 'anthropic-key', dir: 'in'},
		{t: 'echo', pattern: 'anthropic-key', dir: 'in'},
		{t: 'print', pattern: 'anthropic-key', dir: 'out'},
	]);
	assert.deepEqual(s.got.map(m => m.t), ['echo', 'leak', 'leak', 'reply'], 'blocked messages never reached a handler; the secret reply did');
});
