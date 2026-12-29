import {randomBytes} from 'node:crypto';
import type {Logger} from '../api.js';
import type {Authenticated} from './handshake.js';
import {MAX_PLAINTEXT, REKEY_TEXT} from '../kit/noise/transport.js';
import {StreamScanner} from '../kit/secrets.js';
import {scanMessage} from './protocol/scan.js';
import type {WsConnection} from '../kit/ws/socket.js';

export const SESSION_LIMITS = {
	keepMs: 5 * 60_000,
	keepBytes: 4 * 1024 * 1024,
	ackEvery: 64,
	ackMs: 1000,
	helloMs: 5000,
} as const;

export const CLOSE_PROTOCOL = 4003;
export const CLOSE_REPLACED = 4004;
export const CLOSE_FORGOTTEN = 4005;

export type Message = Record<string, unknown> & {t: string};
/** `nb`: the message came unkept (a secret, terminal input): never logged, never sent again. */
export type ChannelHandler = (msg: Message, session: LinkSession, meta?: {nb: boolean}) => void;
export type UiInfo = {ui: string; platform: 'macos' | 'linux' | 'windows'; arch: 'aarch64' | 'x86_64'};

type Kept = {seq: number; text: string; bytes: number; at: number};
type Connection = {ws: WsConnection; auth: Authenticated};

const SESSION_ID = /^[0-9a-f]{32}$/;
const SEMVER = /^\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?$/;
const HELLO_KEYS = new Set(['t', 'ui', 'platform', 'arch', 'session', 'acked']);

export class ProtocolError extends Error {}

/** Parses one plaintext: a JSON object with a string `t`. */
export function parseMessage(b: Uint8Array): Message {
	let v: unknown;
	try {
		v = JSON.parse(Buffer.from(b).toString('utf8'));
	} catch {
		throw new ProtocolError('not JSON');
	}
	if (typeof v !== 'object' || v === null || Array.isArray(v) || typeof (v as {t?: unknown}).t !== 'string') throw new ProtocolError('not a message');
	return v as Message;
}

const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

export function parseHello(m: Message): UiInfo & {session?: string; acked?: number} {
	if (m.t !== 'hello' || Object.keys(m).some(k => !HELLO_KEYS.has(k))) throw new ProtocolError('bad hello');
	const {ui, platform, arch, session, acked} = m;
	if (typeof ui !== 'string' || !SEMVER.test(ui)) throw new ProtocolError('bad hello');
	if (platform !== 'macos' && platform !== 'linux' && platform !== 'windows') throw new ProtocolError('bad hello');
	if (arch !== 'aarch64' && arch !== 'x86_64') throw new ProtocolError('bad hello');
	if (session !== undefined && (typeof session !== 'string' || !SESSION_ID.test(session))) throw new ProtocolError('bad hello');
	if (acked !== undefined && (!isCount(acked) || session === undefined)) throw new ProtocolError('bad hello');
	return {ui, platform, arch, ...(session !== undefined && {session}), ...(acked !== undefined && {acked})};
}

/**
 * One device's session: outlives a dropped connection by up to 5 minutes. Every message but ack and the
 * unkept (`nb`) ones is numbered per direction; what the ui has not acknowledged is kept (5 min, 4 MiB) and
 * sent again when the ui resumes.
 */
export class LinkSession {
	readonly #scanner = new StreamScanner();
	readonly id = randomBytes(16).toString('hex');
	readonly device: string;
	info: UiInfo | undefined;
	#outSeq = 0;
	#inSeq = 0;
	#kept: Kept[] = [];
	#keptBytes = 0;
	/** The highest seq dropped from the buffer before the ui acknowledged it: a resume from before it fails. */
	#lostUpTo = 0;
	#conn: Connection | undefined;
	#unacked = 0;
	#ackTimer: NodeJS.Timeout | undefined;
	#detachedAt: number | undefined;
	readonly #deps: SessionDeps;

	constructor(device: string, deps: SessionDeps) {
		this.device = device;
		this.#deps = deps;
	}

	get connected(): boolean {
		return this.#conn !== undefined;
	}

	get acked(): number {
		return this.#inSeq;
	}

	/** Gone for good: detached longer than the keep time. */
	expired(now: number): boolean {
		return this.#conn === undefined && this.#detachedAt !== undefined && now - this.#detachedAt > SESSION_LIMITS.keepMs;
	}

	/** Can a ui that received everything up to `acked` go on here? */
	canResume(acked: number): boolean {
		return acked <= this.#outSeq && acked >= this.#lostUpTo;
	}

	#prune(now: number): void {
		while (this.#kept.length > 0) {
			const first = this.#kept[0] as Kept;
			if (now - first.at <= SESSION_LIMITS.keepMs && this.#keptBytes <= SESSION_LIMITS.keepBytes) break;
			this.#kept.shift();
			this.#keptBytes -= first.bytes;
			this.#lostUpTo = first.seq;
		}
	}

	#write(text: string): void {
		const c = this.#conn;
		if (!c) return;
		const t = c.auth.transport;
		if (t.dueRekey()) c.ws.send(t.rekeyMessage());
		c.ws.send(t.encrypt(Buffer.from(text, 'utf8')));
	}

	/** Sends one message; `nb` ones (secrets, terminal input) are neither numbered nor kept. */
	send(msg: Message, opts: {nb?: boolean} = {}): void {
		if (this.#blocked(msg, 'out')) return;
		const now = this.#deps.now();
		const body = opts.nb ? {...msg, nb: true} : {...msg, seq: this.#outSeq + 1};
		const text = JSON.stringify(body);
		const bytes = Buffer.byteLength(text);
		if (bytes > MAX_PLAINTEXT) throw new Error('A link message is larger than one Noise message');
		if (!opts.nb) {
			this.#outSeq++;
			this.#kept.push({seq: this.#outSeq, text, bytes, at: now});
			this.#keptBytes += bytes;
			this.#prune(now);
		}
		this.#write(text);
	}

	/** Runs the secret scanner; on a hit logs the pattern (never the text) and tells the channels. */
	#blocked(msg: Message, dir: 'in' | 'out'): boolean {
		const hit = scanMessage(this.#scanner, dir, msg);
		if (!hit) return false;
		this.#deps.log.warn('link message blocked by the secret scanner', {device: this.device, dir, t: msg.t, pattern: hit});
		this.#deps.onBlocked?.(this, msg, hit, dir);
		return true;
	}

	#ack(): void {
		if (this.#ackTimer) clearTimeout(this.#ackTimer);
		this.#ackTimer = undefined;
		this.#unacked = 0;
		this.#write(JSON.stringify({t: 'ack', seq: this.#inSeq}));
	}

	#dropAcked(seq: number): void {
		while (this.#kept.length > 0 && (this.#kept[0] as Kept).seq <= seq) this.#keptBytes -= (this.#kept.shift() as Kept).bytes;
	}

	#receive(raw: Buffer): void {
		const c = this.#conn;
		if (!c) return;
		const plain = c.auth.transport.decrypt(raw);
		if (plain.toString('utf8') === REKEY_TEXT) return;
		const m = parseMessage(plain);
		if (m.t === 'ack') {
			if (Object.keys(m).length !== 2 || !isCount(m.seq) || m.seq > this.#outSeq) throw new ProtocolError('bad ack');
			this.#dropAcked(m.seq);
			return;
		}
		if (m.t === 'hello' || m.t === 'welcome') throw new ProtocolError('a second hello');
		if (m.nb === true) {
			if ('seq' in m) throw new ProtocolError('an nb message with a seq');
		} else {
			if (m.seq !== this.#inSeq + 1) throw new ProtocolError('seq out of order');
			this.#inSeq++;
			if (++this.#unacked >= SESSION_LIMITS.ackEvery) this.#ack();
			else if (!this.#ackTimer) {
				this.#ackTimer = setTimeout(() => this.#ack(), SESSION_LIMITS.ackMs);
				this.#ackTimer.unref();
			}
		}
		const handler = this.#deps.handlerFor(m.t);
		if (!handler) throw new ProtocolError('unknown message type');
		const {seq: _seq, nb: _nb, ...rest} = m;
		// A secret the user types for a prompt is the one thing that may carry one.
		if (!(m.t === 'reply' && m.nb === true) && this.#blocked(rest as Message, 'in')) return;
		handler(rest as Message, this, {nb: m.nb === true});
	}

	/** Takes over a connection whose hello was read; `resumeFrom` is the ui's acked when it resumes here. */
	attach(conn: Connection, resumeFrom: number | undefined): void {
		this.#conn?.ws.close(CLOSE_REPLACED);
		this.#conn = conn;
		this.#detachedAt = undefined;
		this.#unacked = 0;
		this.#write(JSON.stringify({t: 'welcome', api: this.#deps.version, session: this.id, resumed: resumeFrom !== undefined, acked: this.#inSeq}));
		// A resume sends again what the ui missed; a fresh session what was sent before it attached (run.lost).
		if (resumeFrom !== undefined) this.#dropAcked(resumeFrom);
		for (const k of this.#kept) this.#write(k.text);
		conn.auth.inbox.stream(b => {
			if (this.#conn !== conn) return;
			try {
				this.#receive(b);
			} catch (err) {
				this.#deps.log.info('link protocol error', {device: this.device, reason: err instanceof Error ? err.message.slice(0, 80) : 'unknown'});
				conn.ws.close(CLOSE_PROTOCOL);
			}
		});
		conn.auth.inbox.onClose = () => this.#detach(conn);
		if (conn.auth.inbox.closed) this.#detach(conn);
	}

	#detach(conn: Connection): void {
		if (this.#conn !== conn) return;
		this.#conn = undefined;
		this.#detachedAt = this.#deps.now();
		if (this.#ackTimer) clearTimeout(this.#ackTimer);
		this.#ackTimer = undefined;
	}

	close(code: number): void {
		this.#conn?.ws.close(code);
	}
}

export type SessionDeps = {
	version: string;
	log: Logger;
	now: () => number;
	handlerFor: (t: string) => ChannelHandler | undefined;
	/** The secret scanner stopped a message (sent or received): the channel ends what it belonged to. */
	onBlocked?: (session: LinkSession, msg: Message, pattern: string, dir: 'in' | 'out') => void;
};

export type SessionsOptions = Omit<SessionDeps, 'now'> & {
	now?: () => number;
	/** Is the device still paired with this key? Checked after the hello, so a `forget` during a handshake holds. */
	stillPaired?: (auth: Authenticated) => boolean;
	/** A connection joined the device's session (fresh or resumed): unkept messages on the way may be lost. */
	onAttach?: (session: LinkSession) => void;
	/**
	 * A new session started (first connection, or a resume that could not go on): channels drop their state.
	 * `started`: the ui asked for no session to resume (it has just started).
	 */
	onFresh?: (session: LinkSession, previous: LinkSession | undefined, started: boolean) => void;
};

/** One session per device; an authenticated connection sends its hello and joins it. */
export class LinkSessions {
	readonly #byDevice = new Map<string, LinkSession>();
	readonly #opts: SessionsOptions;
	readonly #now: () => number;

	constructor(opts: SessionsOptions) {
		this.#opts = opts;
		this.#now = opts.now ?? Date.now;
	}

	get(device: string): LinkSession | undefined {
		return this.#byDevice.get(device);
	}

	/** Every device's session not yet gone for good. */
	*all(): Iterable<LinkSession> {
		const now = this.#now();
		for (const s of this.#byDevice.values()) if (!s.expired(now)) yield s;
	}

	/** The connection's first message must be the hello, within 5 s; then it joins or starts the session. */
	async accept(auth: Authenticated, ws: WsConnection): Promise<LinkSession | undefined> {
		const first = await auth.inbox.next(Date.now() + SESSION_LIMITS.helloMs);
		if (!first) {
			if (!ws.closed) ws.close(CLOSE_PROTOCOL);
			return undefined;
		}
		let hello: ReturnType<typeof parseHello>;
		try {
			hello = parseHello(parseMessage(auth.transport.decrypt(first)));
		} catch (err) {
			this.#opts.log.info('link protocol error', {device: auth.device, reason: err instanceof Error ? err.message.slice(0, 80) : 'unknown'});
			ws.close(CLOSE_PROTOCOL);
			return undefined;
		}
		if (this.#opts.stillPaired && !this.#opts.stillPaired(auth)) {
			ws.close(CLOSE_FORGOTTEN);
			return undefined;
		}
		const now = this.#now();
		let current = this.#byDevice.get(auth.device);
		if (current?.expired(now)) current = undefined;
		const resume = current !== undefined && hello.session === current.id && current.canResume(hello.acked ?? 0);
		let session = current;
		if (!resume || !session) {
			const previous = this.#byDevice.get(auth.device);
			previous?.close(CLOSE_REPLACED);
			session = new LinkSession(auth.device, {version: this.#opts.version, log: this.#opts.log, now: this.#now, handlerFor: this.#opts.handlerFor, ...(this.#opts.onBlocked && {onBlocked: this.#opts.onBlocked})});
			this.#byDevice.set(auth.device, session);
			this.#opts.onFresh?.(session, previous, hello.session === undefined);
		}
		session.info = {ui: hello.ui, platform: hello.platform, arch: hello.arch};
		session.attach({ws, auth}, resume ? (hello.acked ?? 0) : undefined);
		this.#opts.onAttach?.(session);
		this.#opts.log.info('link connected', {device: auth.device, mode: auth.mode, resumed: resume, ui: hello.ui, platform: hello.platform, ip: ws.remote});
		return session;
	}

	/** `link forget`: the device's connection ends at once and its session is dropped. */
	forget(device: string): void {
		this.#byDevice.get(device)?.close(CLOSE_FORGOTTEN);
		this.#byDevice.delete(device);
	}
}
