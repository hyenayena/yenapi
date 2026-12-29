import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, test} from 'node:test';
import type {Logger} from '../../src/api.js';
import {createLinkEndpoint} from '../../src/link/endpoint.js';
import type {Authenticated} from '../../src/link/handshake.js';
import {HandshakeState} from '../../src/kit/noise/handshake-state.js';
import {CONNECT_PROTOCOL, PAIR_PROTOCOL} from '../../src/link/protocol/hello.js';
import {generateKeyPair} from '../../src/kit/noise/primitives.js';
import {Transport} from '../../src/kit/noise/transport.js';
import {Pairings} from '../../src/link/pairing.js';
import {linkCodes} from '../../src/link/protocol/code.js';
import {fingerprint} from '../../src/link/protocol/fingerprint.js';
import {buildHello, prologue} from '../../src/link/protocol/hello.js';
import {LinkStore} from '../../src/link/store.js';
import {TestSocket} from './client.js';

const noopLog: Logger = {error() {}, warn() {}, info() {}, debug() {}, addRedactor() {}, child: () => noopLog};
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanup.splice(0)) c();
});

async function setup() {
	const dir = mkdtempSync(path.join(tmpdir(), 'link-hs-'));
	const store = new LinkStore(path.join(dir, 'link'));
	const pairings = new Pairings();
	const sessions: Authenticated[] = [];
	const {createServer} = await import('node:http');
	const http = createServer();
	const endpoint = createLinkEndpoint({store, pairings, log: noopLog, clientAddress: req => req.socket.remoteAddress ?? '', onAuthenticated: auth => void sessions.push(auth)});
	http.on('upgrade', (req, socket, head) => endpoint.handle(req, socket, head));
	await new Promise<void>(r => http.listen(0, '127.0.0.1', r));
	const port = (http.address() as {port: number}).port;
	cleanup.push(() => {
		http.closeAllConnections();
		http.close();
		rmSync(dir, {recursive: true, force: true});
	});
	const code = (name: string) => {
		const p = pairings.create(name);
		return linkCodes.encode({pub: store.serverKey().pub, psk: p.psk, id: p.id, expires: Math.floor(p.expires / 1000), url: 'ws://127.0.0.1/ui'});
	};
	return {store, pairings, sessions, port, code, endpoint};
}

async function open(port: number): Promise<TestSocket> {
	const s = await TestSocket.open(port);
	assert.ok(s instanceof TestSocket, 'upgraded');
	cleanup.push(() => s.destroy());
	return s;
}

/** The ui's side of pairing, as the yena app does it. */
async function uiPair(port: number, codeText: string, ui = generateKeyPair()): Promise<{ws: TestSocket; transport?: Transport; error?: string}> {
	const code = linkCodes.parse(codeText);
	const ws = await open(port);
	const hello = buildHello('pair', code.id);
	ws.send(hello);
	const v = await ws.next();
	if (!v) return {ws, error: `closed ${await ws.waitClose()}`};
	const hs = new HandshakeState({protocol: PAIR_PROTOCOL, initiator: true, prologue: prologue(hello, v[0] as number), staticKey: ui.priv, psk: code.psk});
	ws.send(hs.writeMessage(Buffer.alloc(0)));
	const m2 = await ws.next();
	if (!m2) return {ws, error: `closed ${await ws.waitClose()}`};
	hs.readMessage(m2);
	if (!hs.rs?.equals(code.pub)) return {ws, error: 'api key mismatch'};
	ws.send(hs.writeMessage(Buffer.alloc(0)));
	const [send, recv] = hs.split();
	return {ws, transport: new Transport(send, recv, hs.rs)};
}

async function uiConnect(port: number, apiPub: Buffer, ui: {priv: Buffer}): Promise<{ws: TestSocket; transport?: Transport; error?: string}> {
	const ws = await open(port);
	const hello = buildHello('connect');
	ws.send(hello);
	const v = await ws.next();
	if (!v) return {ws, error: `closed ${await ws.waitClose()}`};
	const hs = new HandshakeState({protocol: CONNECT_PROTOCOL, initiator: true, prologue: prologue(hello, v[0] as number), staticKey: ui.priv, remoteStatic: apiPub});
	ws.send(hs.writeMessage(Buffer.alloc(0)));
	const m2 = await ws.next();
	if (!m2) return {ws, error: `closed ${await ws.waitClose()}`};
	hs.readMessage(m2);
	const [send, recv] = hs.split();
	return {ws, transport: new Transport(send, recv, apiPub)};
}

const until = async (cond: () => boolean): Promise<void> => {
	for (let i = 0; i < 300 && !cond(); i++) await new Promise(r => setTimeout(r, 10));
};

test('pairing stores the ui key under the code name and both sides agree on the fingerprint', async () => {
	const s = await setup();
	const ui = generateKeyPair();
	const r = await uiPair(s.port, s.code('laptop'), ui);
	assert.equal(r.error, undefined);
	await until(() => s.sessions.length === 1);
	const auth = s.sessions[0] as Authenticated;
	assert.deepEqual({device: auth.device, mode: auth.mode, version: auth.version}, {device: 'laptop', mode: 'pair', version: 1});
	assert.equal(s.store.byKey(ui.pub)?.name, 'laptop');
	assert.equal(auth.fingerprint, fingerprint(s.store.serverKey().pub, ui.pub));
	const msg = r.transport!.encrypt(Buffer.from('{"t":"hello"}'));
	r.ws.send(msg);
	const got = await auth.inbox.next(Date.now() + 2000);
	assert.equal(auth.transport.decrypt(got!).toString(), '{"t":"hello"}');
	assert.equal(r.transport!.decrypt(auth.transport.encrypt(Buffer.from('ok'))).toString(), 'ok');
});

test('a code works once: the second try is closed with 4001', async () => {
	const s = await setup();
	const code = s.code('laptop');
	assert.equal((await uiPair(s.port, code)).error, undefined);
	assert.equal((await uiPair(s.port, code)).error, 'closed 4001');
	assert.equal(s.store.devices().length, 1);
});

test('a wrong PSK pairs nothing; a code whose key is not this server is caught by the ui', async () => {
	const s = await setup();
	const real = linkCodes.parse(s.code('laptop'));
	const wrongPsk = linkCodes.encode({...real, psk: Buffer.alloc(32, 9)});
	const r = await uiPair(s.port, wrongPsk);
	assert.equal(await r.ws.waitClose(), 4001);
	assert.equal(s.store.devices().length, 0);
	const forged = linkCodes.encode({...linkCodes.parse(s.code('desk')), pub: generateKeyPair().pub});
	assert.equal((await uiPair(s.port, forged)).error, 'api key mismatch');
});

test('a paired device connects; an unknown key or a ui that pinned another api key is closed with 4001', async () => {
	const s = await setup();
	const ui = generateKeyPair();
	await uiPair(s.port, s.code('laptop'), ui);
	const ok = await uiConnect(s.port, s.store.serverKey().pub, ui);
	assert.equal(ok.error, undefined);
	await until(() => s.sessions.length === 2);
	assert.deepEqual({device: s.sessions[1]?.device, mode: s.sessions[1]?.mode}, {device: 'laptop', mode: 'connect'});
	assert.equal((await uiConnect(s.port, s.store.serverKey().pub, generateKeyPair())).error, 'closed 4001');
	const wrong = await uiConnect(s.port, generateKeyPair().pub, ui);
	assert.equal(wrong.error, 'closed 4001');
	s.store.remove('laptop');
	assert.equal((await uiConnect(s.port, s.store.serverKey().pub, ui)).error, 'closed 4001', 'a forgotten device');
});

test('no shared version: 4002; a malformed hello: 1002; a text frame: 1003', async () => {
	const s = await setup();
	const a = await open(s.port);
	a.send(buildHello('connect', undefined, 2, 3));
	assert.equal(await a.waitClose(), 4002);
	const b = await open(s.port);
	b.send(Buffer.from('YLK1\x01\x01\x07'));
	assert.equal(await b.waitClose(), 1002);
	const c = await open(s.port);
	c.sendText('hi');
	assert.equal(await c.waitClose(), 1003);
});

test('an upgrade with Origin (a browser) is 403, another path 404', async () => {
	const s = await setup();
	assert.deepEqual(await TestSocket.open(s.port, '/ui', {Origin: 'https://evil.example'}), {status: 403});
	assert.deepEqual(await TestSocket.open(s.port, '/ui/x'), {status: 404});
});

test('five failed handshakes block the IP', async () => {
	const s = await setup();
	for (let i = 0; i < 5; i++) assert.equal((await uiConnect(s.port, s.store.serverKey().pub, generateKeyPair())).error, 'closed 4001');
	assert.deepEqual(await TestSocket.open(s.port), {status: 429});
});
