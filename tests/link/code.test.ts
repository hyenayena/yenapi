import assert from 'node:assert/strict';
import {test} from 'node:test';
import {base32Decode, base32Encode, words} from '../../src/kit/pairing.js';
import {linkCodes, linkUrlOf} from '../../src/link/protocol/code.js';
import {fingerprint} from '../../src/link/protocol/fingerprint.js';

const sample = {pub: Buffer.alloc(32, 0xa1), psk: Buffer.alloc(32, 0xb2), id: Buffer.alloc(8, 0xc3), expires: 1_800_000_000, url: 'wss://yena.example.com/ui'};

test('a code round-trips and reads in groups of eight after YL1-', () => {
	const code = linkCodes.encode(sample);
	assert.match(code, /^YL1-([0-9A-HJKMNP-TV-Z]{8}-)+[0-9A-HJKMNP-TV-Z]{1,8}$/);
	assert.deepEqual(linkCodes.parse(code), sample);
	assert.deepEqual(linkCodes.parse(` ${code.toLowerCase().replace(/0/g, 'o')} `), sample, 'case, O for 0 and spaces are forgiven');
});

test('a typo, another prefix, a cut code or a bad version is refused with a reason', () => {
	const code = linkCodes.encode(sample);
	const last = code.at(-1) === 'A' ? 'B' : 'A';
	assert.throws(() => linkCodes.parse(code.slice(0, -1) + last), /checksum|stray bits/);
	assert.throws(() => linkCodes.parse(code.replace('YL1-', 'YD1-')), /not a yena link pairing code/);
	assert.throws(() => linkCodes.parse(code.slice(0, 30)), /too short|checksum|stray/);
	assert.throws(() => linkCodes.parse('YL1-U'), /not in the code alphabet/);
});

test('base32 is Crockford and round-trips any length', () => {
	for (let n = 0; n < 40; n++) {
		const b = Buffer.from(Array.from({length: n}, (_, i) => (i * 37 + n) & 0xff));
		assert.deepEqual(base32Decode(base32Encode(b)), b);
	}
});

test('URLs: ws or wss, a host, /ui when no path; the web address maps to it', () => {
	assert.equal(linkCodes.normalizeUrl('WSS://Yena.Example.com'), 'wss://yena.example.com/ui');
	assert.equal(linkUrlOf('https://yena.example.com'), 'wss://yena.example.com/ui');
	assert.equal(linkUrlOf('http://127.0.0.1:8080'), 'ws://127.0.0.1:8080/ui');
	for (const bad of ['http://x', 'wss://', 'wss://u@x', 'wss://x?q', 'wss://x#f', 'wss://a b', `wss://${'a'.repeat(200)}`]) assert.throws(() => linkCodes.normalizeUrl(bad), Error, bad);
	assert.throws(() => linkCodes.encode({...sample, id: Buffer.alloc(4)}), /length/);
});

test('the fingerprint is six words of the list, and depends on both keys', () => {
	assert.equal(words().length, 256);
	const f = fingerprint(sample.pub, sample.psk);
	assert.equal(f.split(' ').length, 6);
	assert.ok(f.split(' ').every(w => words().includes(w)));
	assert.notEqual(fingerprint(sample.pub, Buffer.alloc(32, 1)), f);
	assert.equal(fingerprint(sample.pub, sample.psk), f);
});

test('the code and fingerprint vectors of protocol/vectors.json match byte for byte', async () => {
	const {readFileSync} = await import('node:fs');
	const v = JSON.parse(readFileSync(new URL('../../protocol/vectors.json', import.meta.url), 'utf8')) as {
		code: {apiPub: string; psk: string; id: string; expires: number; url: string; code: string};
		fingerprint: {apiPub: string; uiPub: string; words: string};
	};
	const c = v.code;
	const p = {pub: Buffer.from(c.apiPub, 'hex'), psk: Buffer.from(c.psk, 'hex'), id: Buffer.from(c.id, 'hex'), expires: c.expires, url: c.url};
	assert.equal(linkCodes.encode(p), c.code);
	assert.deepEqual(linkCodes.parse(c.code), p);
	assert.equal(fingerprint(Buffer.from(v.fingerprint.apiPub, 'hex'), Buffer.from(v.fingerprint.uiPub, 'hex')), v.fingerprint.words);
});
