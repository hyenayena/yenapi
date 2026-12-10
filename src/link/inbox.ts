import type {WsConnection} from './ws/socket.js';

// Before a reader streams them, at most this much waits: a peer cannot fill memory while the handshake runs.
export const INBOX_MAX_ITEMS = 16;
export const INBOX_MAX_BYTES = 256 * 1024;

/** Turns a socket's messages into awaitable reads with deadlines; a close wakes every reader. */
export class Inbox {
	readonly #items: Buffer[] = [];
	#queued = 0;
	#waiter: ((b: Buffer | undefined) => void) | undefined;
	#closed = false;
	closeCode: number | undefined;
	onMessage: ((b: Buffer) => void) | undefined;

	constructor(ws: WsConnection) {
		ws.listen({
			onMessage: b => {
				if (this.onMessage) return this.onMessage(b);
				if (this.#waiter) {
					const w = this.#waiter;
					this.#waiter = undefined;
					w(b);
				} else if (this.#items.length >= INBOX_MAX_ITEMS || this.#queued + b.length > INBOX_MAX_BYTES) {
					ws.close(1008);
				} else {
					this.#items.push(b);
					this.#queued += b.length;
				}
			},
			onClose: code => {
				this.#closed = true;
				this.closeCode = code;
				const w = this.#waiter;
				this.#waiter = undefined;
				w?.(undefined);
				this.onClose?.();
			},
		});
	}

	onClose: (() => void) | undefined;

	get closed(): boolean {
		return this.#closed;
	}

	/** The next message, or undefined when the socket closed or the deadline passed. */
	next(deadlineMs: number): Promise<Buffer | undefined> {
		const now = this.#items.shift();
		if (now) {
			this.#queued -= now.length;
			return Promise.resolve(now);
		}
		if (this.#closed) return Promise.resolve(undefined);
		return new Promise(resolve => {
			const t = setTimeout(() => {
				this.#waiter = undefined;
				resolve(undefined);
			}, Math.max(0, deadlineMs - Date.now()));
			t.unref();
			this.#waiter = b => {
				clearTimeout(t);
				resolve(b);
			};
		});
	}

	/** Hands the rest of the messages to `fn` from now on. */
	stream(fn: (b: Buffer) => void): void {
		this.onMessage = fn;
		this.#queued = 0;
		for (const b of this.#items.splice(0)) fn(b);
	}
}
