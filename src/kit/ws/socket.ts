import type {Duplex} from 'node:stream';
import {buildFrame, closePayload, OP, parseFrame} from './frames.js';

/** `onText` gets the text messages of a socket opened with `text`. */
export type WsEvents = {onMessage(b: Buffer): void; onText?(s: string): void; onClose(code: number | undefined): void};

export type WsLimits = {
	/** The largest message, its fragments together. */
	message: number;
	pingMs: number;
	/** A peer that says nothing for so long is gone. */
	silenceMs: number;
	sendQueueBytes: number;
};

/** One upgraded socket with pings, a silence timeout and a bounded send queue. */
export class WsConnection {
	readonly #socket: Duplex;
	readonly #limits: WsLimits;
	readonly #text: boolean;
	#buf: Buffer = Buffer.alloc(0);
	#closed = false;
	#events: WsEvents | undefined;
	#lastSeen = Date.now();
	// The message whose fragments are coming in: its kind (0: none) and what is here of it.
	#kind = 0;
	#parts: Buffer[] = [];
	#bytes = 0;
	readonly #timer: NodeJS.Timeout;
	readonly remote: string;

	constructor(
		socket: Duplex,
		/** `text`: text messages and fragments are taken too; without it only whole binary messages. */
		opts: {remote: string; head: Buffer; limits: WsLimits; text?: boolean},
	) {
		this.#socket = socket;
		this.#limits = opts.limits;
		this.#text = opts.text === true;
		this.remote = opts.remote;
		socket.on('data', (d: Buffer) => this.#data(d));
		socket.on('close', () => this.#finish(undefined));
		socket.on('error', () => this.#finish(undefined));
		this.#timer = setInterval(() => {
			if (Date.now() - this.#lastSeen > this.#limits.silenceMs) this.close(1001);
			else this.#write(OP.ping, Buffer.alloc(0));
		}, this.#limits.pingMs);
		this.#timer.unref();
		if (opts.head.length > 0) this.#data(opts.head);
	}

	listen(events: WsEvents): void {
		this.#events = events;
	}

	get closed(): boolean {
		return this.#closed;
	}

	#data(d: Buffer): void {
		if (this.#closed) return;
		this.#lastSeen = Date.now();
		this.#buf = this.#buf.length === 0 ? d : Buffer.concat([this.#buf, d]);
		for (;;) {
			const r = parseFrame(this.#buf, this.#limits.message);
			if ('need' in r) return;
			if ('close' in r) return this.close(r.close);
			this.#buf = this.#buf.subarray(r.used);
			const {op, fin, payload} = r.frame;
			if (op === OP.ping) this.#write(OP.pong, payload);
			else if (op === OP.close) return this.close(payload.length >= 2 ? payload.readUInt16BE(0) : 1000);
			else if (op !== OP.pong) this.#part(op, fin, payload);
			if (this.#closed) return;
		}
	}

	#part(op: number, fin: boolean, payload: Buffer): void {
		if (!this.#text) {
			if (op === OP.text) return this.close(1003);
			if (op === OP.continuation || !fin) return this.close(1002);
			this.#events?.onMessage(payload);
			return;
		}
		if ((op === OP.continuation) !== (this.#kind !== 0)) return this.close(1002);
		if (op !== OP.continuation) this.#kind = op;
		this.#parts.push(payload);
		this.#bytes += payload.length;
		if (this.#bytes > this.#limits.message) return this.close(1009);
		if (!fin) return;
		const whole = this.#parts.length === 1 ? (this.#parts[0] as Buffer) : Buffer.concat(this.#parts);
		const kind = this.#kind;
		this.#kind = 0;
		this.#parts = [];
		this.#bytes = 0;
		if (kind === OP.text) this.#events?.onText?.(whole.toString('utf8'));
		else this.#events?.onMessage(whole);
	}

	#write(op: number, payload: Uint8Array): void {
		if (this.#closed || this.#socket.destroyed) return;
		if (this.#socket.writableLength > this.#limits.sendQueueBytes) {
			this.close(1008);
			return;
		}
		this.#socket.write(buildFrame(op, payload));
	}

	send(payload: Uint8Array): void {
		this.#write(OP.binary, payload);
	}

	sendText(s: string): void {
		this.#write(OP.text, Buffer.from(s, 'utf8'));
	}

	close(code: number): void {
		if (this.#closed) return;
		if (!this.#socket.destroyed) this.#socket.write(buildFrame(OP.close, closePayload(code)));
		this.#finish(code);
		const s = this.#socket;
		s.end();
		setTimeout(() => s.destroy(), 2000).unref();
	}

	#finish(code: number | undefined): void {
		if (this.#closed) return;
		this.#closed = true;
		clearInterval(this.#timer);
		this.#events?.onClose(code);
	}
}
