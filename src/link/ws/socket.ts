import type {Duplex} from 'node:stream';
import {LIMITS} from '../limits.js';
import {buildFrame, closePayload, OP, parseFrame} from './frames.js';

export type WsEvents = {onMessage(b: Buffer): void; onClose(code: number | undefined): void};

/** One upgraded socket: binary messages only, pings every 30 s, closed after 90 s of silence, a bounded send queue. */
export class WsConnection {
	readonly #socket: Duplex;
	#buf = Buffer.alloc(0);
	#closed = false;
	#events: WsEvents | undefined;
	#lastSeen = Date.now();
	#timer: NodeJS.Timeout | undefined;
	readonly remote: string;

	constructor(socket: Duplex, remote: string, head: Buffer) {
		this.#socket = socket;
		this.remote = remote;
		socket.on('data', (d: Buffer) => this.#data(d));
		socket.on('close', () => this.#finish(undefined));
		socket.on('error', () => this.#finish(undefined));
		this.#timer = setInterval(() => {
			if (Date.now() - this.#lastSeen > LIMITS.silenceMs) this.close(1001);
			else this.#write(OP.ping, Buffer.alloc(0));
		}, LIMITS.pingMs);
		this.#timer.unref();
		if (head.length > 0) this.#data(head);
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
		this.#buf = Buffer.concat([this.#buf, d]);
		for (;;) {
			const r = parseFrame(this.#buf, LIMITS.wsMessage);
			if ('need' in r) return;
			if ('close' in r) return this.close(r.close);
			this.#buf = this.#buf.subarray(r.used);
			const {op, payload} = r.frame;
			if (op === OP.binary) this.#events?.onMessage(payload);
			else if (op === OP.ping) this.#write(OP.pong, payload);
			else if (op === OP.close) return this.close(payload.length >= 2 ? payload.readUInt16BE(0) : 1000);
		}
	}

	#write(op: number, payload: Uint8Array): void {
		if (this.#closed || this.#socket.destroyed) return;
		if (this.#socket.writableLength > LIMITS.sendQueueBytes) {
			this.close(1008);
			return;
		}
		this.#socket.write(buildFrame(op, payload));
	}

	send(payload: Uint8Array): void {
		this.#write(OP.binary, payload);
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
		if (this.#timer) clearInterval(this.#timer);
		this.#events?.onClose(code);
	}
}
