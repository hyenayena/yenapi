import type {Logger} from '../api.js';
import {Inbox} from './inbox.js';
import {LIMITS} from './limits.js';
import {CONNECT_PROTOCOL, HandshakeState, PAIR_PROTOCOL} from './noise/handshake-state.js';
import {Transport} from './noise/transport.js';
import type {Pairings} from './pairing.js';
import {fingerprint} from './protocol/fingerprint.js';
import {chooseVersion, parseHello, prologue} from './protocol/hello.js';
import type {LinkStore} from './store.js';
import type {RateGate} from './ws/rate.js';
import type {WsConnection} from './ws/socket.js';

export const CLOSE_AUTH = 4001;
export const CLOSE_VERSION = 4002;

export type Authenticated = {device: string; version: number; transport: Transport; mode: 'pair' | 'connect'; inbox: Inbox; fingerprint: string};

type Failure = 'timeout' | 'hello' | 'version' | 'decrypt' | 'unknown-code' | 'unknown-device' | 'limit' | 'store';

class Fail extends Error {
	constructor(
		readonly reason: Failure,
		readonly counted = true,
	) {
		super(reason);
	}
}

export type HandshakeDeps = {store: LinkStore; pairings: Pairings; gate: RateGate; log: Logger};

/**
 * Drives one upgraded /ui socket to an authenticated device, or closes it: 4001 with no detail for every
 * authentication failure, 4002 when no version is shared, 1002 for a malformed hello.
 */
export async function handshake(ws: WsConnection, deps: HandshakeDeps): Promise<Authenticated | undefined> {
	const {store, pairings, gate, log} = deps;
	const inbox = new Inbox(ws);
	const deadline = Date.now() + LIMITS.handshakeMs;
	let mode: 'pair' | 'connect' | undefined;
	try {
		const first = await inbox.next(Math.min(deadline, Date.now() + LIMITS.helloMs));
		if (!first) throw new Fail('timeout');
		const hello = parseHello(first);
		if (!hello) {
			ws.close(1002);
			throw new Fail('hello');
		}
		mode = hello.mode;
		const version = chooseVersion(hello);
		if (version === undefined) {
			ws.close(CLOSE_VERSION);
			throw new Fail('version', false);
		}
		ws.send(Buffer.from([version]));
		let server: ReturnType<LinkStore['serverKey']>;
		try {
			server = store.serverKey();
		} catch {
			throw new Fail('store', false);
		}
		const pro = prologue(hello.bytes, version);
		const read = async (): Promise<Buffer> => {
			const m = await inbox.next(deadline);
			if (!m) throw new Fail('timeout');
			if (m.length > LIMITS.handshakeMessage) throw new Fail('limit');
			return m;
		};
		if (hello.mode === 'pair') {
			const pending = pairings.take(hello.id);
			if (!pending) throw new Fail('unknown-code');
			const hs = new HandshakeState({protocol: PAIR_PROTOCOL, initiator: false, prologue: pro, staticKey: server.priv.bytes, psk: pending.psk.bytes});
			try {
				hs.readMessage(await read());
				ws.send(hs.writeMessage(Buffer.alloc(0)));
				hs.readMessage(await read());
			} catch (e) {
				throw e instanceof Fail ? e : new Fail('decrypt');
			}
			const rs = hs.rs as Buffer;
			try {
				store.add(pending.name, rs);
			} catch {
				throw new Fail('store');
			}
			const [send, recv] = hs.split();
			gate.release(ws.remote);
			gate.trust(ws.remote);
			log.info('link device paired', {device: pending.name, ip: ws.remote});
			return {device: pending.name, version, transport: new Transport(send, recv, rs), mode: 'pair', inbox, fingerprint: fingerprint(server.pub, rs)};
		}
		const hs = new HandshakeState({protocol: CONNECT_PROTOCOL, initiator: false, prologue: pro, staticKey: server.priv.bytes, onRemoteStatic: pub => store.byKey(pub) !== undefined});
		try {
			hs.readMessage(await read());
		} catch (e) {
			throw e instanceof Fail ? e : new Fail(/unknown remote/.test(String(e)) ? 'unknown-device' : 'decrypt');
		}
		const device = store.byKey(hs.rs as Buffer);
		if (!device) throw new Fail('unknown-device');
		ws.send(hs.writeMessage(Buffer.alloc(0)));
		const [send, recv] = hs.split();
		gate.release(ws.remote);
		gate.trust(ws.remote);
		return {device: device.name, version, transport: new Transport(send, recv, hs.rs as Buffer), mode: 'connect', inbox, fingerprint: fingerprint(server.pub, hs.rs as Buffer)};
	} catch (e) {
		const f = e instanceof Fail ? e : new Fail('decrypt');
		gate.release(ws.remote);
		if (f.counted) gate.fail(ws.remote);
		log.info('link handshake failed', {reason: f.reason, ...(mode && {mode}), ip: ws.remote});
		if (!ws.closed) ws.close(CLOSE_AUTH);
		return undefined;
	}
}
