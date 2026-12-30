import type {CipherState} from './cipher-state.js';
import {NoiseError} from './primitives.js';

export const REKEY_TEXT = '{"t":"rekey"}';
const REKEY_MESSAGES = 4096;
const REKEY_MS = 600_000;
const MAX_MESSAGE = 65_535;
export const MAX_PLAINTEXT = MAX_MESSAGE - 16;

/** One side of an established session; each side rekeys its send direction every 4096 messages or 10 minutes. */
export class Transport {
	#send: CipherState;
	#recv: CipherState;
	#sent = 0;
	#since: number;
	readonly remoteStatic: Buffer;
	readonly #now: () => number;

	constructor(send: CipherState, recv: CipherState, remoteStatic: Buffer, now: () => number = Date.now) {
		this.#send = send;
		this.#recv = recv;
		this.remoteStatic = remoteStatic;
		this.#now = now;
		this.#since = now();
	}

	dueRekey(): boolean {
		return this.#sent + 1 >= REKEY_MESSAGES || this.#now() - this.#since >= REKEY_MS;
	}

	encrypt(plaintext: Uint8Array): Buffer {
		if (plaintext.length > MAX_PLAINTEXT) throw new NoiseError('message too large');
		this.#sent++;
		return this.#send.encryptWithAd(Buffer.alloc(0), plaintext);
	}

	rekeyMessage(): Buffer {
		const out = this.encrypt(Buffer.from(REKEY_TEXT));
		this.#send.rekey();
		this.#sent = 0;
		this.#since = this.#now();
		return out;
	}

	decrypt(message: Uint8Array): Buffer {
		if (message.length > MAX_MESSAGE) throw new NoiseError('message too large');
		const p = this.#recv.decryptWithAd(Buffer.alloc(0), message);
		if (p.toString('utf8') === REKEY_TEXT) this.#recv.rekey();
		return p;
	}
}
