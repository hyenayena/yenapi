import assert from 'node:assert/strict';
import {request} from 'node:http';
import {createServer as netServer, connect} from 'node:net';
import {once} from 'node:events';
import {afterEach, test} from 'node:test';
import type {Logger} from '../../src/api.js';
import {readServerConfig} from '../../src/server/config.js';
import {configureProxy} from '../../src/server/proxy.js';
import {createHostServer, type HostServer} from '../../src/server/server.js';

const noopLog: Logger = {error() {}, warn() {}, info() {}, debug() {}, addRedactor() {}, child: () => noopLog};
const started: HostServer[] = [];
afterEach(() => {
	for (const s of started.splice(0)) s.stop();
	configureProxy(undefined);
});

async function freePort(): Promise<number> {
	const s = netServer().listen(0, '127.0.0.1');
	await once(s, 'listening');
	const port = (s.address() as {port: number}).port;
	s.close();
	await once(s, 'close');
	return port;
}

async function running(env: Record<string, string> = {}, retryMs?: number): Promise<{server: HostServer; port: number}> {
	const port = await freePort();
	const server = createHostServer({config: readServerConfig({YENA_WEB_PORT: String(port), ...env}), log: noopLog, ...(retryMs !== undefined && {retryMs})});
	started.push(server);
	server.start();
	for (let i = 0; i < 100 && server.status().state !== 'running'; i++) await new Promise(r => setTimeout(r, 10));
	return {server, port};
}

function get(port: number, path: string): Promise<{status: number; body: string}> {
	return new Promise((resolve, reject) => {
		request({host: '127.0.0.1', port, path, agent: false}, res => {
			let body = '';
			res.on('data', c => (body += String(c)));
			res.on('end', () => resolve({status: res.statusCode ?? 0, body}));
		})
			.on('error', reject)
			.end();
	});
}

/** Sends an upgrade request and returns the first chunk the server writes back. */
async function upgrade(port: number, path: string): Promise<string> {
	const socket = connect(port, '127.0.0.1');
	await once(socket, 'connect');
	socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
	const [chunk] = (await once(socket, 'data')) as [Buffer];
	socket.destroy();
	return String(chunk);
}

test('a bad config leaves the server failed with the reason and never listening', () => {
	const server = createHostServer({config: readServerConfig({YENA_WEB_PORT: '0'}), log: noopLog});
	server.start();
	assert.equal(server.status().state, 'failed');
	assert.match(server.status().error ?? '', /Invalid YENA_WEB_PORT/);
});

test('it listens, reports its address, and stops', async () => {
	const {server, port} = await running();
	assert.deepEqual({state: server.status().state, port: server.status().port}, {state: 'running', port});
	assert.equal(server.status().baseUrl, `http://127.0.0.1:${port}`);
	server.stop();
	assert.equal(server.status().state, 'stopped');
});

test('YENA_WEB_URL is the base address', async () => {
	const {server} = await running({YENA_WEB_URL: 'https://api.example.com'});
	assert.equal(server.baseUrl(), 'https://api.example.com');
	assert.equal(server.forModule('web').baseUrl(), 'https://api.example.com');
});

test('without a request handler every request is 404; one module serves them, a second is refused', async () => {
	const {server, port} = await running();
	assert.equal((await get(port, '/web/x')).status, 404);
	const off = server.forModule('web').handleRequests((req, res) => void res.writeHead(200).end(`page ${req.url}`));
	assert.deepEqual(await get(port, '/web/x'), {status: 200, body: 'page /web/x'});
	assert.throws(() => server.forModule('other').handleRequests(() => {}), /already served by web/);
	off();
	assert.equal((await get(port, '/web/x')).status, 404);
});

test('a handler that throws gets 500, not a crash', async () => {
	const {server, port} = await running();
	server.forModule('web').handleRequests(() => {
		throw new Error('boom');
	});
	assert.equal((await get(port, '/')).status, 500);
	assert.equal(server.status().state, 'running');
});

test('a module registers upgrades only under its own name; /ui belongs to the host', () => {
	const server = createHostServer({config: readServerConfig({}), log: noopLog});
	const doer = server.forModule('doer');
	const off = doer.registerUpgrade('/doer', () => {});
	doer.registerUpgrade('/doer/v2', () => {});
	for (const bad of ['/pin', '/doerx', '/', 'doer', '/doer/', '/doer/../x', '/doer/A', '/doer//x']) assert.throws(() => doer.registerUpgrade(bad, () => {}), /Invalid upgrade path/, bad);
	assert.throws(() => doer.registerUpgrade('/doer', () => {}), /already registered/);
	assert.throws(() => server.forModule('ui').registerUpgrade('/ui', () => {}), /belongs to the host/);
	assert.throws(() => server.forModule('Bad'), /Invalid module name/);
	assert.throws(() => server.registerHostUpgrade('/doer2', () => {}), /not a host path/);
	server.registerHostUpgrade('/ui', () => {});
	assert.deepEqual(server.upgradePaths(), ['/doer', '/doer/v2', '/ui']);
	off();
	assert.deepEqual(server.upgradePaths(), ['/doer/v2', '/ui']);
});

test('upgrades reach their handler by exact path; others get 404; a throwing handler drops the socket', async () => {
	const {server, port} = await running();
	server.registerHostUpgrade('/ui', (_req, socket) => void socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\nui'));
	server.forModule('doer').registerUpgrade('/doer', () => {
		throw new Error('boom');
	});
	assert.match(await upgrade(port, '/ui?x=1'), /^HTTP\/1\.1 101/);
	assert.match(await upgrade(port, '/nothing'), /^HTTP\/1\.1 404/);
	const socket = connect(port, '127.0.0.1');
	await once(socket, 'connect');
	socket.write('GET /doer HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
	await once(socket, 'close');
	assert.equal(server.status().state, 'running');
});

test('a busy port is reported and tried again until it is free', async () => {
	const port = await freePort();
	const blocker = netServer().listen(port, '0.0.0.0');
	await once(blocker, 'listening');
	const server = createHostServer({config: readServerConfig({YENA_WEB_PORT: String(port)}), log: noopLog, retryMs: 50});
	started.push(server);
	server.start();
	for (let i = 0; i < 100 && server.status().state !== 'busy'; i++) await new Promise(r => setTimeout(r, 10));
	assert.equal(server.status().state, 'busy');
	blocker.close();
	for (let i = 0; i < 200 && server.status().state !== 'running'; i++) await new Promise(r => setTimeout(r, 10));
	assert.equal(server.status().state, 'running');
});

test('the module view gives the proxy-aware client address', async () => {
	const server = createHostServer({config: readServerConfig({YENA_WEB_PROXY: 'cloudflare'}), log: noopLog});
	const view = server.forModule('web');
	const req = {headers: {'cf-connecting-ip': '203.0.113.7', 'x-forwarded-proto': 'https'}, socket: {remoteAddress: '127.0.0.1'}};
	assert.equal(view.clientAddress(req), '203.0.113.7');
	assert.equal(view.viaHttps(req), true);
	assert.equal(view.clientAddress({headers: req.headers, socket: {remoteAddress: '198.51.100.9'}}), '198.51.100.9');
});
