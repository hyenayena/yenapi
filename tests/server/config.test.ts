import assert from 'node:assert/strict';
import {test} from 'node:test';
import {originFor, readServerConfig} from '../../src/server/config.js';

test('unset or empty uses the default port', () => {
	assert.deepEqual(readServerConfig({}), {port: 80});
	assert.deepEqual(readServerConfig({YENA_WEB_PORT: ''}), {port: 80});
});

test('a valid port is used', () => {
	assert.deepEqual(readServerConfig({YENA_WEB_PORT: '8080'}), {port: 8080});
	assert.deepEqual(readServerConfig({YENA_WEB_PORT: '1024'}), {port: 1024});
	assert.deepEqual(readServerConfig({YENA_WEB_PORT: '1'}), {port: 1});
	assert.deepEqual(readServerConfig({YENA_WEB_PORT: '65535'}), {port: 65535});
});

test('an invalid value is refused without being echoed', () => {
	for (const v of ['0', '65536', '99999', '123456', 'abc', '80a0', ' 8080', '-5', '8080.5']) {
		const r = readServerConfig({YENA_WEB_PORT: v});
		assert.ok('error' in r, v);
		assert.equal(r.error.includes(v), false);
	}
});

test('the standard port is left out of the address', () => {
	assert.equal(originFor(80), 'http://127.0.0.1');
	assert.equal(originFor(8080), 'http://127.0.0.1:8080');
});

test('YENA_WEB_URL sets where links point, as an origin only', async () => {
	const {baseUrlOf, readUrl} = await import('../../src/server/config.js');
	assert.deepEqual(readServerConfig({YENA_WEB_URL: 'https://Yena.Example.com/'}), {port: 80, url: 'https://yena.example.com'});
	assert.deepEqual(readServerConfig({YENA_WEB_URL: 'http://box:8080', YENA_WEB_PORT: '8080'}), {port: 8080, url: 'http://box:8080'});
	for (const bad of ['yena.example.com', 'ftp://x', 'https://x/path', 'https://x?q=1', 'https://user@x', 'https://', 'https://a b', 'https://-x.com']) {
		assert.ok('error' in readUrl(bad), bad);
		assert.ok('error' in readServerConfig({YENA_WEB_URL: bad}), bad);
	}
	assert.equal(baseUrlOf({port: 80}), 'http://127.0.0.1');
	assert.equal(baseUrlOf({port: 80, url: 'https://yena.example.com'}), 'https://yena.example.com');
});

test('the proxy settings are part of the config, and a bad one is the config error', () => {
	assert.deepEqual(readServerConfig({YENA_WEB_PROXY: 'cloudflare', YENA_WEB_PROXY_FROM: '172.30.0.2'}), {port: 80, proxy: 'cloudflare', from: [{ip: '172.30.0.2'}]});
	assert.ok('error' in readServerConfig({YENA_WEB_PROXY: 'nginx'}));
	assert.ok('error' in readServerConfig({YENA_WEB_PROXY_FROM: '10.0.0.1'}));
});
