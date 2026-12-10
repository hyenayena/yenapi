import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {clientAddress, configureProxy, fromProxy, readProxy, viaHttps} from '../../src/server/proxy.js';

const req = (peer: string, headers: Record<string, string> = {}) => ({headers, socket: {remoteAddress: peer}});
const cf = {'cf-connecting-ip': '203.0.113.7', 'x-forwarded-proto': 'https'};

afterEach(() => configureProxy(undefined));

test('YENA_WEB_PROXY takes cloudflare or nothing', () => {
	assert.deepEqual(readProxy({}), {});
	assert.deepEqual(readProxy({YENA_WEB_PROXY: ''}), {});
	assert.deepEqual(readProxy({YENA_WEB_PROXY: 'cloudflare'}), {proxy: 'cloudflare'});
	assert.ok('error' in readProxy({YENA_WEB_PROXY: 'nginx'}));
});

test('YENA_WEB_PROXY_FROM takes IPs and IPv4 networks, and needs YENA_WEB_PROXY', () => {
	assert.deepEqual(readProxy({YENA_WEB_PROXY: 'cloudflare', YENA_WEB_PROXY_FROM: '172.30.0.2, 10.0.0.0/8,fd00::1'}), {
		proxy: 'cloudflare',
		from: [{ip: '172.30.0.2'}, {net: 0x0a000000, mask: 0xff000000}, {ip: 'fd00::1'}],
	});
	for (const bad of ['x', '10.0.0.0/33', '10.0.0.0/8/1', 'fd00::/8', '300.1.1.1']) assert.ok('error' in readProxy({YENA_WEB_PROXY: 'cloudflare', YENA_WEB_PROXY_FROM: bad}), bad);
	assert.ok('error' in readProxy({YENA_WEB_PROXY_FROM: '10.0.0.1'}));
});

test('with YENA_WEB_PROXY_FROM only those addresses are the proxy, not every private one', () => {
	const from = readProxy({YENA_WEB_PROXY: 'cloudflare', YENA_WEB_PROXY_FROM: '172.30.0.0/29,::1'});
	assert.ok(!('error' in from));
	configureProxy(from.proxy, from.from);
	for (const peer of ['172.30.0.2', '::ffff:172.30.0.7', '::1']) assert.equal(clientAddress(req(peer, cf)), '203.0.113.7', peer);
	for (const peer of ['172.30.0.8', '172.18.0.3', '127.0.0.1', '10.0.0.1']) {
		assert.equal(clientAddress(req(peer, cf)), peer, `${peer} is a neighbour, not the proxy`);
		assert.equal(viaHttps(req(peer, cf)), false, peer);
	}
});

test('without a proxy the headers are ignored and the socket peer counts', () => {
	assert.equal(clientAddress(req('::ffff:172.17.0.1', cf)), '172.17.0.1');
	assert.equal(viaHttps(req('127.0.0.1', cf)), false);
});

test('behind cloudflare the header counts only on a connection from this machine or a private network', () => {
	configureProxy('cloudflare');
	for (const peer of ['127.0.0.1', '::ffff:172.17.0.1', '192.168.65.1', '10.1.2.3', '::1', 'fd00::5']) {
		assert.equal(clientAddress(req(peer, cf)), '203.0.113.7', peer);
		assert.equal(viaHttps(req(peer, cf)), true, peer);
	}
	assert.equal(clientAddress(req('198.51.100.9', cf)), '198.51.100.9', 'a direct client cannot forge its address');
	assert.equal(viaHttps(req('198.51.100.9', cf)), false);
	assert.equal(fromProxy(req('8.8.8.8')), false);
	assert.equal(clientAddress(req('127.0.0.1', {'cf-connecting-ip': 'not an ip'})), '127.0.0.1');
	assert.equal(clientAddress(req('127.0.0.1')), '127.0.0.1');
	assert.equal(clientAddress(req('127.0.0.1', {'cf-connecting-ip': '2001:db8::1'})), '2001:db8::1');
	assert.equal(clientAddress(req('172.32.0.1', cf)), '172.32.0.1', '172.32/16 is not private');
	assert.equal(clientAddress(req('fe80::1', cf)), 'fe80::1', 'link-local is not the proxy');
	assert.equal(viaHttps(req('127.0.0.1', {'x-forwarded-proto': 'http'})), false);
});
