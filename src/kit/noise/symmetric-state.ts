import {CipherState} from './cipher-state.js';
import {hash, HASH_LEN, hkdf, type Cipher} from './primitives.js';

export class SymmetricState {
	ck: Buffer;
	h: Buffer;
	readonly cs: CipherState;

	constructor(protocolName: string, cipher: Cipher) {
		this.cs = new CipherState(cipher);
		const name = Buffer.from(protocolName, 'ascii');
		this.h = name.length <= HASH_LEN ? Buffer.concat([name, Buffer.alloc(HASH_LEN - name.length)]) : hash(name);
		this.ck = Buffer.from(this.h);
	}

	mixKey(ikm: Uint8Array): void {
		const [ck, k] = hkdf(this.ck, ikm, 2) as [Buffer, Buffer];
		this.ck = ck;
		this.cs.initializeKey(k);
	}

	mixHash(data: Uint8Array): void {
		this.h = hash(this.h, data);
	}

	mixKeyAndHash(ikm: Uint8Array): void {
		const [ck, th, k] = hkdf(this.ck, ikm, 3) as [Buffer, Buffer, Buffer];
		this.ck = ck;
		this.mixHash(th);
		this.cs.initializeKey(k);
	}

	encryptAndHash(plaintext: Uint8Array): Buffer {
		const c = this.cs.encryptWithAd(this.h, plaintext);
		this.mixHash(c);
		return c;
	}

	decryptAndHash(ciphertext: Uint8Array): Buffer {
		const p = this.cs.decryptWithAd(this.h, ciphertext);
		this.mixHash(ciphertext);
		return p;
	}

	split(): [CipherState, CipherState] {
		const [k1, k2] = hkdf(this.ck, Buffer.alloc(0), 2) as [Buffer, Buffer];
		const c1 = new CipherState(this.cs.cipher);
		const c2 = new CipherState(this.cs.cipher);
		c1.initializeKey(k1);
		c2.initializeKey(k2);
		return [c1, c2];
	}
}
