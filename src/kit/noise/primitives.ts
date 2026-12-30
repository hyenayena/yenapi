import {createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync} from 'node:crypto';

// DER wrappers around a raw 32-byte X25519 key (RFC 8410).
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

export const DH_LEN = 32;
export const HASH_LEN = 32;
export const TAG_LEN = 16;
export const MAX_NONCE = (1n << 64n) - 1n;

export class NoiseError extends Error {}

const privateKeyObject = (raw: Uint8Array) => createPrivateKey({key: Buffer.concat([PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8'});

export function publicOf(priv: Uint8Array): Buffer {
	if (priv.length !== DH_LEN) throw new NoiseError('bad key length');
	const spki = createPublicKey(privateKeyObject(priv)).export({format: 'der', type: 'spki'});
	return Buffer.from(spki.subarray(SPKI_PREFIX.length));
}

export function generateKeyPair(): {priv: Buffer; pub: Buffer} {
	const {privateKey} = generateKeyPairSync('x25519');
	const pkcs8 = privateKey.export({format: 'der', type: 'pkcs8'});
	const priv = Buffer.from(pkcs8.subarray(PKCS8_PREFIX.length));
	return {priv, pub: publicOf(priv)};
}

export function dh(priv: Uint8Array, pub: Uint8Array): Buffer {
	if (pub.length !== DH_LEN) throw new NoiseError('bad public key');
	let out: Buffer;
	try {
		out = diffieHellman({privateKey: privateKeyObject(priv), publicKey: createPublicKey({key: Buffer.concat([SPKI_PREFIX, pub]), format: 'der', type: 'spki'})});
	} catch {
		throw new NoiseError('key agreement failed');
	}
	if (out.every(b => b === 0)) throw new NoiseError('key agreement failed');
	return out;
}

/** Noise's cipher names. The yena app's link uses AESGCM (Bun's node:crypto has no ChaChaPoly), yenadoer ChaChaPoly. */
export type Cipher = 'AESGCM' | 'ChaChaPoly';

const NODE_CIPHER = {AESGCM: 'aes-256-gcm', ChaChaPoly: 'chacha20-poly1305'} as const;

// 32 zero bits, then the counter as a 64-bit number: big-endian for AESGCM, little-endian for ChaChaPoly.
const nonce = (cipher: Cipher, n: bigint): Buffer => {
	const b = Buffer.alloc(12);
	if (cipher === 'AESGCM') b.writeBigUInt64BE(n, 4);
	else b.writeBigUInt64LE(n, 4);
	return b;
};

export function encrypt(cipher: Cipher, k: Uint8Array, n: bigint, ad: Uint8Array, plaintext: Uint8Array): Buffer {
	const c = createCipheriv(NODE_CIPHER[cipher] as 'aes-256-gcm', k, nonce(cipher, n), {authTagLength: TAG_LEN});
	c.setAAD(ad, {plaintextLength: plaintext.length});
	return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
}

export function decrypt(cipher: Cipher, k: Uint8Array, n: bigint, ad: Uint8Array, ciphertext: Uint8Array): Buffer {
	if (ciphertext.length < TAG_LEN) throw new NoiseError('decrypt failed');
	const d = createDecipheriv(NODE_CIPHER[cipher] as 'aes-256-gcm', k, nonce(cipher, n), {authTagLength: TAG_LEN});
	d.setAAD(ad, {plaintextLength: ciphertext.length - TAG_LEN});
	d.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_LEN));
	try {
		return Buffer.concat([d.update(ciphertext.subarray(0, ciphertext.length - TAG_LEN)), d.final()]);
	} catch {
		throw new NoiseError('decrypt failed');
	}
}

export const hash = (...parts: Uint8Array[]): Buffer => {
	const h = createHash('sha256');
	for (const p of parts) h.update(p);
	return h.digest();
};

export const hmac = (key: Uint8Array, ...parts: Uint8Array[]): Buffer => {
	const h = createHmac('sha256', key);
	for (const p of parts) h.update(p);
	return h.digest();
};

export function hkdf(ck: Uint8Array, ikm: Uint8Array, outputs: 2 | 3): Buffer[] {
	const temp = hmac(ck, ikm);
	const o1 = hmac(temp, Buffer.from([1]));
	const o2 = hmac(temp, o1, Buffer.from([2]));
	if (outputs === 2) return [o1, o2];
	return [o1, o2, hmac(temp, o2, Buffer.from([3]))];
}

/** Holds key bytes without showing them in JSON.stringify or util.inspect. */
export class Secret {
	readonly #bytes: Buffer;
	constructor(bytes: Uint8Array) {
		this.#bytes = Buffer.from(bytes);
	}
	get bytes(): Buffer {
		return this.#bytes;
	}
	toJSON(): string {
		return '[secret]';
	}
	[Symbol.for('nodejs.util.inspect.custom')](): string {
		return 'Secret(..)';
	}
}
