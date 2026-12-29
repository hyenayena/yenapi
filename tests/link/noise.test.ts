import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {HandshakeState} from '../../src/kit/noise/handshake-state.js';
import {CONNECT_PROTOCOL, PAIR_PROTOCOL} from '../../src/link/protocol/hello.js';
import {CipherState} from '../../src/kit/noise/cipher-state.js';
import {generateKeyPair, publicOf} from '../../src/kit/noise/primitives.js';
import {Transport} from '../../src/kit/noise/transport.js';

type Vector = {
	protocol_name: string;
	init_prologue: string;
	init_static: string;
	init_ephemeral: string;
	init_remote_static?: string;
	init_psks?: string[];
	resp_static: string;
	resp_ephemeral: string;
	handshake_hash: string;
	messages: {payload: string; ciphertext: string}[];
};

const vectors = JSON.parse(readFileSync(new URL('../../protocol/vectors.json', import.meta.url), 'utf8')) as {noise: Vector[]};
const hex = (s: string) => Buffer.from(s, 'hex');

test('the vectors cover both link protocols', () => {
	assert.deepEqual(vectors.noise.map(v => v.protocol_name).sort(), [CONNECT_PROTOCOL, PAIR_PROTOCOL].sort());
});

for (const v of vectors.noise) {
	test(`${v.protocol_name} matches the cacophony vector byte for byte in both roles`, () => {
		const common = {protocol: v.protocol_name, prologue: hex(v.init_prologue), ...(v.init_psks && {psk: hex(v.init_psks[0] as string)})};
		const init = new HandshakeState({...common, initiator: true, staticKey: hex(v.init_static), ephemeral: hex(v.init_ephemeral), ...(v.init_remote_static && {remoteStatic: hex(v.init_remote_static)})});
		const resp = new HandshakeState({...common, initiator: false, staticKey: hex(v.resp_static), ephemeral: hex(v.resp_ephemeral)});
		let i = 0;
		for (; !init.finished; i++) {
			const m = v.messages[i] as {payload: string; ciphertext: string};
			const [w, r] = i % 2 === 0 ? [init, resp] : [resp, init];
			const out = w.writeMessage(hex(m.payload));
			assert.equal(out.toString('hex'), m.ciphertext, `handshake message ${i + 1}`);
			assert.equal(r.readMessage(out).toString('hex'), m.payload);
		}
		assert.equal(init.handshakeHash.toString('hex'), v.handshake_hash);
		assert.equal(resp.handshakeHash.toString('hex'), v.handshake_hash);
		assert.equal(resp.rs?.toString('hex'), publicOf(hex(v.init_static)).toString('hex'));
		const [is, ir] = init.split();
		const [rs, rr] = resp.split();
		const a = new Transport(is, ir, resp.rs as Buffer);
		const b = new Transport(rs, rr, Buffer.alloc(32));
		for (; i < v.messages.length; i++) {
			const m = v.messages[i] as {payload: string; ciphertext: string};
			const [w, r] = i % 2 === 0 ? [a, b] : [b, a];
			const c = w.encrypt(hex(m.payload));
			assert.equal(c.toString('hex'), m.ciphertext, `transport message ${i + 1}`);
			assert.equal(r.decrypt(c).toString('hex'), m.payload);
		}
	});
}

const pair = (psk: Buffer, uiKey = generateKeyPair(), apiKey = generateKeyPair()) => {
	const prologue = Buffer.from('yena-link/1\n');
	const ui = new HandshakeState({protocol: PAIR_PROTOCOL, prologue, initiator: true, staticKey: uiKey.priv, psk});
	const api = new HandshakeState({protocol: PAIR_PROTOCOL, prologue, initiator: false, staticKey: apiKey.priv, psk});
	return {ui, api, uiKey, apiKey};
};

test('a wrong PSK or a flipped byte fails the pairing handshake', () => {
	const psk = Buffer.alloc(32, 7);
	const {ui} = pair(psk);
	const other = pair(Buffer.alloc(32, 8));
	other.api.readMessage(ui.writeMessage(Buffer.alloc(0)));
	ui.readMessage(other.api.writeMessage(Buffer.alloc(0)));
	assert.throws(() => other.api.readMessage(ui.writeMessage(Buffer.alloc(0))), /decrypt failed/, 'XXpsk3 mixes the PSK into message 3');
	const ok = pair(psk);
	const m1 = ok.ui.writeMessage(Buffer.alloc(0));
	ok.api.readMessage(m1);
	const m2 = ok.api.writeMessage(Buffer.alloc(0));
	m2[m2.length - 1] = (m2[m2.length - 1] as number) ^ 1;
	assert.throws(() => ok.ui.readMessage(m2), /decrypt failed/);
});

test('the connect handshake refuses an unknown ui key and a ui that pinned another api key', () => {
	const prologue = Buffer.from('yena-link/1\n');
	const api = generateKeyPair();
	const ui = generateKeyPair();
	const refusing = new HandshakeState({protocol: CONNECT_PROTOCOL, prologue, initiator: false, staticKey: api.priv, onRemoteStatic: () => false});
	const init = new HandshakeState({protocol: CONNECT_PROTOCOL, prologue, initiator: true, staticKey: ui.priv, remoteStatic: api.pub});
	assert.throws(() => refusing.readMessage(init.writeMessage(Buffer.alloc(0))), /unknown remote key/);
	const wrongPin = new HandshakeState({protocol: CONNECT_PROTOCOL, prologue, initiator: true, staticKey: ui.priv, remoteStatic: generateKeyPair().pub});
	const resp = new HandshakeState({protocol: CONNECT_PROTOCOL, prologue, initiator: false, staticKey: api.priv});
	assert.throws(() => resp.readMessage(wrongPin.writeMessage(Buffer.alloc(0))), /decrypt failed/);
});

test('a different prologue (a changed hello) fails the handshake', () => {
	const api = generateKeyPair();
	const ui = generateKeyPair();
	const init = new HandshakeState({protocol: CONNECT_PROTOCOL, prologue: Buffer.from('yena-link/1\nA'), initiator: true, staticKey: ui.priv, remoteStatic: api.pub});
	const resp = new HandshakeState({protocol: CONNECT_PROTOCOL, prologue: Buffer.from('yena-link/1\nB'), initiator: false, staticKey: api.priv});
	assert.throws(() => resp.readMessage(init.writeMessage(Buffer.alloc(0))), /decrypt failed/);
});

test('transport: replayed or reordered messages fail, rekey keeps both sides in step', () => {
	const {ui, api} = pair(Buffer.alloc(32, 1));
	api.readMessage(ui.writeMessage(Buffer.alloc(0)));
	ui.readMessage(api.writeMessage(Buffer.alloc(0)));
	api.readMessage(ui.writeMessage(Buffer.alloc(0)));
	const [us, ur] = ui.split();
	const [as, ar] = api.split();
	const u = new Transport(us, ur, Buffer.alloc(32));
	const a = new Transport(as, ar, Buffer.alloc(32));
	const m1 = u.encrypt(Buffer.from('one'));
	const m2 = u.encrypt(Buffer.from('two'));
	assert.throws(() => a.decrypt(m2), /decrypt failed/, 'out of order');
	assert.equal(a.decrypt(m1).toString(), 'one');
	assert.throws(() => a.decrypt(m1), /decrypt failed/, 'a replay');
	assert.equal(a.decrypt(m2).toString(), 'two');
	assert.equal(a.decrypt(u.rekeyMessage()).toString(), '{"t":"rekey"}');
	assert.equal(a.decrypt(u.encrypt(Buffer.from('after'))).toString(), 'after');
	assert.equal(u.decrypt(a.encrypt(Buffer.from('back'))).toString(), 'back');
});

test('the nonce counter refuses to wrap', () => {
	const c = new CipherState('AESGCM');
	c.initializeKey(Buffer.alloc(32, 3));
	c.n = (1n << 64n) - 1n;
	assert.throws(() => c.encryptWithAd(Buffer.alloc(0), Buffer.from('x')), /nonce exhausted/);
});
