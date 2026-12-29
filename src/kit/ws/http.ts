import {createHash} from 'node:crypto';
import type {Duplex} from 'node:stream';
import {normalizeIp, type RateGate} from './rate.js';
import {WsConnection, type WsLimits} from './socket.js';

/** An upgrade request as the host's server hands it over. */
export type UpgradeRequest = {method?: string; url?: string; headers: Readonly<Record<string, string | string[] | undefined>>; socket: {remoteAddress?: string}};

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const REASON = {400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 429: 'Too Many Requests'} as const;
type Refusal = keyof typeof REASON;

function refuse(socket: Duplex, status: Refusal): void {
	socket.end(`HTTP/1.1 ${status} ${REASON[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
	setTimeout(() => socket.destroy(), 1000).unref();
}

export type UpgradeOutcome = {ok: true} | {ok: false; status: Refusal};

const header = (req: UpgradeRequest, name: string): string | undefined => {
	const v = req.headers[name];
	return Array.isArray(v) ? v.join(', ') : v;
};

/** The checks of an upgrade request to `path`, apart from the rate gate. A browser (it sends an origin) is refused. */
export function checkUpgrade(req: UpgradeRequest, path: string): UpgradeOutcome {
	if (req.method !== 'GET' || req.url !== path) return {ok: false, status: 404};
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

export type UpgradeOptions<R extends UpgradeRequest> = {
	path: string;
	gate: RateGate;
	/** The address the rate gate counts, behind the configured proxy. */
	clientAddress: (req: R) => string;
	limits: WsLimits;
	text?: boolean;
	onSocket: (ws: WsConnection, ip: string) => void;
};

/** The handler the host's server calls for an upgrade to `path`: checks, the rate gate, then a WebSocket. */
export function upgradeHandler<R extends UpgradeRequest>(o: UpgradeOptions<R>): (req: R, socket: Duplex, head: Buffer) => void {
	return (req, socket, head) => {
		const ip = normalizeIp(o.clientAddress(req));
		const check = checkUpgrade(req, o.path);
		if (!check.ok) return refuse(socket, check.status);
		if (!o.gate.admit(ip)) return refuse(socket, 429);
		const accept = createHash('sha1').update(`${header(req, 'sec-websocket-key')}${GUID}`).digest('base64');
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		o.onSocket(new WsConnection(socket, {remote: ip, head, limits: o.limits, ...(o.text && {text: true})}), ip);
	};
}
