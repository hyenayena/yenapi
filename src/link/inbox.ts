import type {WsConnection} from './ws/socket.js';

/** Turns a socket's messages into awaitable reads with deadlines; a close wakes every reader. */
export class Inbox {
	readonly #items: Buffer[] = [];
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
				} else this.#items.push(b);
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
		if (now) return Promise.resolve(now);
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
		for (const b of this.#items.splice(0)) fn(b);
	}
}
