import {decrypt, encrypt, MAX_NONCE, NoiseError, Secret, type Cipher} from './primitives.js';

const ZEROS = Buffer.alloc(32);

export class CipherState {
	#k: Secret | undefined;
	n = 0n;

	constructor(readonly cipher: Cipher) {}

	initializeKey(k: Uint8Array | undefined): void {
		this.#k = k === undefined ? undefined : new Secret(k);
		this.n = 0n;
	}

	hasKey(): boolean {
		return this.#k !== undefined;
	}

	encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Buffer {
		if (!this.#k) return Buffer.from(plaintext);
		if (this.n >= MAX_NONCE) throw new NoiseError('nonce exhausted');
		const out = encrypt(this.cipher, this.#k.bytes, this.n, ad, plaintext);
		this.n++;
		return out;
	}

	decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Buffer {
		if (!this.#k) return Buffer.from(ciphertext);
		if (this.n >= MAX_NONCE) throw new NoiseError('nonce exhausted');
		const out = decrypt(this.cipher, this.#k.bytes, this.n, ad, ciphertext);
		this.n++;
		return out;
	}

	/** Noise Rekey(): k = the first 32 bytes of ENCRYPT(k, 2^64-1, zerolen, zeros). */
	rekey(): void {
		if (!this.#k) return;
		this.#k = new Secret(encrypt(this.cipher, this.#k.bytes, MAX_NONCE, Buffer.alloc(0), ZEROS).subarray(0, 32));
	}
}
