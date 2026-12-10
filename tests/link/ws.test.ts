import assert from 'node:assert/strict';
import {test} from 'node:test';
import {buildFrame, OP, parseFrame} from '../../src/link/ws/frames.js';
import {RateGate} from '../../src/link/ws/rate.js';

const masked = (op: number, payload: Buffer, fin = true): Buffer => {
	const f = buildFrame(op, payload);
	const head = f.subarray(0, f.length - payload.length);
	head[0] = (head[0] as number) & (fin ? 0xff : 0x7f);
	head[1] = (head[1] as number) | 0x80;
	const mask = Buffer.from([1, 2, 3, 4]);
	return Buffer.concat([head, mask, Buffer.from(payload.map((b, i) => b ^ (mask[i & 3] as number)))]);
};

test('frames: binary is read, text 1003, unmasked or fragmented 1002, oversize 1009', () => {
	const r = parseFrame(masked(OP.binary, Buffer.from('hi')), 65_535);
	assert.ok('frame' in r && r.frame.payload.toString() === 'hi');
	assert.deepEqual(parseFrame(masked(OP.text, Buffer.from('x')), 65_535), {close: 1003});
	assert.deepEqual(parseFrame(buildFrame(OP.binary, Buffer.from('x')), 65_535), {close: 1002});
	assert.deepEqual(parseFrame(masked(OP.binary, Buffer.from('x'), false), 65_535), {close: 1002});
	assert.deepEqual(parseFrame(masked(OP.binary, Buffer.alloc(70_000)), 65_535), {close: 1009});
	assert.deepEqual(parseFrame(masked(OP.binary, Buffer.from('hello')).subarray(0, 4), 65_535), {need: true});
});

test('the rate gate caps sockets per IP and blocks after failed handshakes', () => {
	let now = 0;
	const g = new RateGate(() => now);
	for (let i = 0; i < 2; i++) assert.ok(g.admit('1.1.1.1'));
	assert.equal(g.admit('1.1.1.1'), false, 'two unauthenticated sockets per IP');
	for (let i = 0; i < 2; i++) g.release('1.1.1.1');
	for (let i = 0; i < 5; i++) g.fail('2.2.2.2');
	assert.equal(g.admit('2.2.2.2'), false, 'blocked after five failures');
	now += 16 * 60_000;
	assert.ok(g.admit('2.2.2.2'));
});

test('a flood from many IPs fills the shared slots but not those of an IP where a ui signed in', () => {
	const g = new RateGate();
	g.trust('9.9.9.9');
	for (let i = 0; i < 4; i++) for (let k = 0; k < 2; k++) assert.ok(g.admit(`10.0.${i}.1`));
	assert.equal(g.admit('8.8.8.8'), false, 'the shared slots are full');
	assert.ok(g.admit('9.9.9.9'), 'the known IP still gets in');
});

test('IPv6 clients are counted by their /64; IPv4 by the address', async () => {
	const {rateKey} = await import('../../src/link/ws/rate.js');
	assert.equal(rateKey('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
	assert.equal(rateKey('2001:db8:1:2:bbbb:cccc:dddd:eeee'), '2001:db8:1:2::/64');
	assert.equal(rateKey('2001:0db8::1'), '2001:db8:0:0::/64');
	assert.equal(rateKey('::1'), '0:0:0:0::/64');
	assert.equal(rateKey('203.0.113.7'), '203.0.113.7');
	const g = new RateGate();
	for (let i = 0; i < 5; i++) g.fail(`2001:db8:1:2::${i + 1}`);
	assert.equal(g.admit('2001:db8:1:2::ffff'), false, 'another address in the same /64 is blocked too');
	assert.ok(g.admit('2001:db8:1:3::1'));
});
