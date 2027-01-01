import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer, type Socket} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, test} from 'node:test';
import type {Logger} from '../../src/api.js';
import {createChatChannel} from '../../src/link/channels/chat.js';
import {LinkSession, ProtocolError, type Message} from '../../src/link/session.js';

const noopLog: Logger = {error() {}, warn() {}, info() {}, debug() {}, addRedactor() {}, child: () => noopLog};
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanup.splice(0)) c();
});

async function setup() {
	const dir = mkdtempSync(path.join(tmpdir(), 'link-chat-'));
	const sock = path.join(dir, 'chat.sock');
	const fromUi: string[] = [];
	const conns: Socket[] = [];
	const server = createServer(c => {
		conns.push(c);
		let buf = '';
		c.setEncoding('utf8');
		c.on('data', (d: string) => {
			buf += d;
			let nl: number;
			while ((nl = buf.indexOf('\n')) >= 0) {
				fromUi.push(buf.slice(0, nl));
				buf = buf.slice(nl + 1);
			}
		});
	});
	await new Promise<void>(r => server.listen(sock, r));
	cleanup.push(() => {
		for (const c of conns) c.destroy();
		server.close();
		rmSync(dir, {recursive: true, force: true});
	});
	const sent: Message[] = [];
	const session = new LinkSession('laptop', {version: '0', log: noopLog, now: Date.now, handlerFor: () => undefined});
	session.send = (m: Message) => void sent.push(m);
	const ch = createChatChannel({socketPath: () => sock, session: () => session, log: noopLog});
	return {ch, session, sent, fromUi, conns};
}

const until = async (cond: () => boolean): Promise<void> => {
	for (let i = 0; i < 300 && !cond(); i++) await new Promise(r => setTimeout(r, 5));
};

test('frames go through unchanged both ways; a large frame comes in pieces and leaves whole', async () => {
	const s = await setup();
	s.ch.handlers['chat.open']!({t: 'chat.open'}, s.session);
	await until(() => s.conns.length === 1);
	s.ch.handlers.chat!({t: 'chat', line: '{"t":"hello","v":1}'}, s.session);
	const big = JSON.stringify({t: 'send', text: 'x'.repeat(100_000)});
	s.ch.handlers.chat!({t: 'chat', line: big.slice(0, 60_000), more: true}, s.session);
	s.ch.handlers.chat!({t: 'chat', line: big.slice(60_000)}, s.session);
	await until(() => s.fromUi.length === 2);
	assert.deepEqual(s.fromUi, ['{"t":"hello","v":1}', big]);
	const answer = JSON.stringify({t: 'snapshot', text: 'y'.repeat(120_000)});
	s.conns[0]!.write(`{"t":"welcome"}\n${answer}\n`);
	await until(() => s.sent.length >= 4);
	assert.deepEqual(s.sent[0], {t: 'chat', line: '{"t":"welcome"}'});
	const pieces = s.sent.slice(1);
	assert.ok(pieces.slice(0, -1).every(m => m.more === true) && !('more' in (pieces.at(-1) as object)));
	assert.equal(pieces.map(m => m.line).join(''), answer);
});

test('the chat host closing the socket tells the ui; a new session or chat.close ends the tunnel', async () => {
	const s = await setup();
	s.ch.handlers['chat.open']!({t: 'chat.open'}, s.session);
	await until(() => s.conns.length === 1);
	s.conns[0]!.destroy();
	await until(() => s.sent.length === 1);
	assert.deepEqual(s.sent, [{t: 'chat.closed', reason: 'the chat host closed the connection'}]);
	s.ch.handlers['chat.open']!({t: 'chat.open'}, s.session);
	await until(() => s.conns.length === 2);
	s.ch.onFresh(s.session, false);
	assert.deepEqual(s.sent.at(-1), {t: 'chat.closed', reason: 'a new link session'});
	await until(() => s.conns[1]!.destroyed || s.conns[1]!.readableEnded);
});

test('after a new start of the service an app that was here before is told that its tunnel is gone; one that just began is not', async () => {
	const s = await setup();
	s.ch.onFresh(s.session, true);
	assert.deepEqual(s.sent, []);
	s.ch.onFresh(s.session, false);
	assert.deepEqual(s.sent, [{t: 'chat.closed', reason: 'a new link session'}]);
});

test('a newline inside a frame or a stray key is a protocol error', async () => {
	const s = await setup();
	s.ch.handlers['chat.open']!({t: 'chat.open'}, s.session);
	assert.throws(() => s.ch.handlers.chat!({t: 'chat', line: '{}\n{}'}, s.session), /newline/);
	assert.throws(() => s.ch.handlers.chat!({t: 'chat', line: '{}', x: 1}, s.session), ProtocolError);
	assert.throws(() => s.ch.handlers['chat.open']!({t: 'chat.open', x: 1}, s.session), ProtocolError);
});

test('a chat frame after the tunnel closed is answered with chat.closed, not a protocol error (a resume sends it again)', async () => {
	const s = await setup();
	s.ch.handlers.chat!({t: 'chat', line: '{"t":"send"', more: true}, s.session);
	assert.deepEqual(s.sent, [], 'a middle piece: nothing yet');
	s.ch.handlers.chat!({t: 'chat', line: '{"t":"interrupt"}'}, s.session);
	assert.deepEqual(s.sent, [{t: 'chat.closed', reason: 'no chat is open on this connection'}]);
});
