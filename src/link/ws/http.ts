import {createHash} from 'node:crypto';
import type {Duplex} from 'node:stream';
import {normalizeIp, type RateGate} from './rate.js';
import {WsConnection} from './socket.js';

/** An upgrade request as the host's server hands it over. */
export type UpgradeRequest = {method?: string; url?: string; headers: Readonly<Record<string, string | string[] | undefined>>; socket: {remoteAddress?: string}};

export const LINK_PATH = '/ui';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function refuse(socket: Duplex, status: number, text: string): void {
	socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
	setTimeout(() => socket.destroy(), 1000).unref();
}

export type UpgradeOutcome = {ok: true} | {ok: false; status: number};

const header = (req: UpgradeRequest, name: string): string | undefined => {
	const v = req.headers[name];
	return Array.isArray(v) ? v.join(', ') : v;
};

/** The checks of an upgrade request, apart from the rate gate. */
export function checkUpgrade(req: UpgradeRequest): UpgradeOutcome {
	if (req.method !== 'GET' || req.url !== LINK_PATH) return {ok: false, status: 404};
	if (header(req, 'origin') !== undefined) return {ok: false, status: 403};
	const key = header(req, 'sec-websocket-key');
	const valid =
		(header(req, 'upgrade') ?? '').toLowerCase() === 'websocket' &&
		(header(req, 'connection') ?? '').toLowerCase().split(',').map(s => s.trim()).includes('upgrade') &&
		header(req, 'sec-websocket-version') === '13' &&
		typeof key === 'string' &&
		/^[A-Za-z0-9+/]{22}==$/.test(key);
	return valid ? {ok: true} : {ok: false, status: 400};
}

/** The handler the host's server calls for an upgrade to /ui: checks, the rate gate, then a WebSocket. */
export function upgradeHandler(gate: RateGate, clientAddress: (req: UpgradeRequest) => string, onSocket: (ws: WsConnection, ip: string) => void): (req: UpgradeRequest, socket: Duplex, head: Buffer) => void {
	return (req, socket, head) => {
		const ip = normalizeIp(clientAddress(req));
		const check = checkUpgrade(req);
		if (!check.ok) return refuse(socket, check.status, check.status === 403 ? 'Forbidden' : check.status === 404 ? 'Not Found' : 'Bad Request');
		if (!gate.admit(ip)) return refuse(socket, 429, 'Too Many Requests');
		const accept = createHash('sha1').update(`${header(req, 'sec-websocket-key')}${GUID}`).digest('base64');
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		onSocket(new WsConnection(socket, ip, head), ip);
	};
}
