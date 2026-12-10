import {createHash, randomBytes} from 'node:crypto';
import {connect, type Socket} from 'node:net';
import {once} from 'node:events';
import {buildFrame, OP} from '../../src/link/ws/frames.js';

/** A minimal ui-side WebSocket for tests: masked binary frames out, the server's unmasked frames in. */
export class TestSocket {
	readonly messages: Buffer[] = [];
	closeCode: number | undefined;
	closed = false;
	#buf = Buffer.alloc(0);
	#waiters: (() => void)[] = [];

	private constructor(readonly socket: Socket) {
		socket.on('data', (d: Buffer) => this.#data(d));
		socket.on('close', () => {
			this.closed = true;
			this.#wake();
		});
	}

	static async open(port: number, path = '/ui', headers: Record<string, string> = {}): Promise<TestSocket | {status: number}> {
		const socket = connect(port, '127.0.0.1');
		await once(socket, 'connect');
		const key = randomBytes(16).toString('base64');
		const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
		socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n${extra}\r\n`);
		let head = Buffer.alloc(0);
		while (!head.includes('\r\n\r\n')) {
			const [chunk] = (await Promise.race([once(socket, 'data'), once(socket, 'close').then(() => [Buffer.alloc(0)])])) as [Buffer];
			if (chunk.length === 0) return {status: 0};
			head = Buffer.concat([head, chunk]);
		}
		const end = head.indexOf('\r\n\r\n') + 4;
		const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head.toString('latin1'))?.[1] ?? 0);
		if (status !== 101) {
			socket.destroy();
			return {status};
		}
		const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
		if (!head.toString('latin1').includes(`Sec-WebSocket-Accept: ${accept}`)) throw new Error('bad accept');
		const ts = new TestSocket(socket);
		if (head.length > end) ts.#data(head.subarray(end));
		return ts;
	}

	#wake(): void {
		for (const w of this.#waiters.splice(0)) w();
	}

	#data(d: Buffer): void {
		this.#buf = Buffer.concat([this.#buf, d]);
		for (;;) {
			if (this.#buf.length < 2) return;
			const op = (this.#buf[0] as number) & 0x0f;
			let len = (this.#buf[1] as number) & 0x7f;
			let off = 2;
			if (len === 126) {
				if (this.#buf.length < 4) return;
				len = this.#buf.readUInt16BE(2);
				off = 4;
			} else if (len === 127) {
				if (this.#buf.length < 10) return;
				len = Number(this.#buf.readBigUInt64BE(2));
				off = 10;
			}
			if (this.#buf.length < off + len) return;
			const payload = this.#buf.subarray(off, off + len);
			this.#buf = this.#buf.subarray(off + len);
			if (op === OP.binary) this.messages.push(Buffer.from(payload));
			else if (op === OP.close) this.closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
			else if (op === OP.ping) this.#write(OP.pong, payload);
			this.#wake();
		}
	}

	#write(op: number, payload: Uint8Array): void {
		const f = buildFrame(op, payload);
		const headLen = f.length - payload.length;
		const head = Buffer.from(f.subarray(0, headLen));
		head[1] = (head[1] as number) | 0x80;
		const mask = randomBytes(4);
		this.socket.write(Buffer.concat([head, mask, Buffer.from(payload.map((b, i) => b ^ (mask[i & 3] as number)))]));
	}

	send(payload: Uint8Array): void {
		this.#write(OP.binary, payload);
	}

	sendText(text: string): void {
		this.#write(OP.text, Buffer.from(text));
	}

	/** The next binary message, or undefined when the socket closes first or after `ms`. */
	async next(ms = 3000): Promise<Buffer | undefined> {
		const end = Date.now() + ms;
		while (this.messages.length === 0 && !this.closed && this.closeCode === undefined && Date.now() < end) {
			await new Promise<void>(r => {
				const t = setTimeout(r, Math.max(1, end - Date.now()));
				this.#waiters.push(() => {
					clearTimeout(t);
					r();
				});
			});
		}
		return this.messages.shift();
	}

	async waitClose(ms = 3000): Promise<number | undefined> {
		const end = Date.now() + ms;
		while (this.closeCode === undefined && !this.closed && Date.now() < end) await new Promise(r => setTimeout(r, 5));
		return this.closeCode;
	}

	destroy(): void {
		this.socket.destroy();
	}
}
