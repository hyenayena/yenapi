import type {CipherState} from './cipher-state.js';
import {dh, DH_LEN, generateKeyPair, NoiseError, publicOf, Secret, type Cipher} from './primitives.js';
import {SymmetricState} from './symmetric-state.js';

/** The two handshakes yena uses: pairing with a one-time code's key, and connecting with known keys. */
export type HandshakePattern = 'XXpsk3' | 'IK';

export const protocolName = (pattern: HandshakePattern, cipher: Cipher): string => `Noise_${pattern}_25519_${cipher}_SHA256`;

type Token = 'e' | 's' | 'ee' | 'es' | 'se' | 'ss' | 'psk';

const PATTERNS: Record<HandshakePattern, {pre: 'none' | 'rs'; messages: Token[][]; psk: boolean}> = {
	XXpsk3: {pre: 'none', messages: [['e'], ['e', 'ee', 's', 'es'], ['s', 'se', 'psk']], psk: true},
	IK: {pre: 'rs', messages: [['e', 'es', 's', 'ss'], ['e', 'ee', 'se']], psk: false},
};

export type HandshakeOptions = {
	/** Noise's own name of the protocol (`protocolName`). */
	protocol: string;
	initiator: boolean;
	prologue: Uint8Array;
	staticKey: Uint8Array;
	remoteStatic?: Uint8Array;
	psk?: Uint8Array;
	/** Tests only: a fixed ephemeral private key. */
	ephemeral?: Uint8Array;
	/** Called as soon as the remote static key is known; false ends the handshake. */
	onRemoteStatic?: (pub: Buffer) => boolean;
};

export class HandshakeState {
	readonly #ss: SymmetricState;
	readonly #initiator: boolean;
	readonly #messages: Token[][];
	readonly #psk: Secret | undefined;
	readonly #usesPsk: boolean;
	readonly #s: Secret;
	readonly #sPub: Buffer;
	#e: Secret | undefined;
	#ePub: Buffer | undefined;
	#fixedE: Uint8Array | undefined;
	rs: Buffer | undefined;
	re: Buffer | undefined;
	#index = 0;
	readonly #onRemoteStatic: ((pub: Buffer) => boolean) | undefined;

	constructor(o: HandshakeOptions) {
		const [, pattern, cipher] = /^Noise_(XXpsk3|IK)_25519_(AESGCM|ChaChaPoly)_SHA256$/.exec(o.protocol) ?? [];
		if (pattern === undefined) throw new NoiseError('unsupported protocol');
		const p = PATTERNS[pattern as HandshakePattern];
		if (p.psk && (!o.psk || o.psk.length !== 32)) throw new NoiseError('a 32-byte PSK is needed');
		this.#ss = new SymmetricState(o.protocol, cipher as Cipher);
		this.#initiator = o.initiator;
		this.#messages = p.messages;
		this.#usesPsk = p.psk;
		this.#psk = o.psk ? new Secret(o.psk) : undefined;
		this.#s = new Secret(o.staticKey);
		this.#sPub = publicOf(o.staticKey);
		this.#fixedE = o.ephemeral;
		this.#onRemoteStatic = o.onRemoteStatic;
		this.#ss.mixHash(o.prologue);
		if (p.pre === 'rs') {
			if (o.initiator) {
				if (!o.remoteStatic) throw new NoiseError('IK needs the responder key');
				this.rs = Buffer.from(o.remoteStatic);
				this.#ss.mixHash(this.rs);
			} else {
				this.#ss.mixHash(this.#sPub);
			}
		}
	}

	get finished(): boolean {
		return this.#index >= this.#messages.length;
	}

	get myTurn(): boolean {
		return !this.finished && (this.#index % 2 === 0) === this.#initiator;
	}

	get handshakeHash(): Buffer {
		return Buffer.from(this.#ss.h);
	}

	#dh(token: Token): Buffer {
		const e = this.#e?.bytes;
		const s = this.#s.bytes;
		const pick = (local: 'e' | 's', remote: 'e' | 's'): Buffer => {
			const l = local === 'e' ? e : s;
			const r = remote === 'e' ? this.re : this.rs;
			if (!l || !r) throw new NoiseError('missing key');
			return dh(l, r);
		};
		switch (token) {
			case 'ee':
				return pick('e', 'e');
			case 'ss':
				return pick('s', 's');
			case 'es':
				return this.#initiator ? pick('e', 's') : pick('s', 'e');
			case 'se':
				return this.#initiator ? pick('s', 'e') : pick('e', 's');
			default:
				throw new NoiseError('not a DH token');
		}
	}

	writeMessage(payload: Uint8Array): Buffer {
		if (!this.myTurn) throw new NoiseError('not our turn');
		const out: Buffer[] = [];
		for (const t of this.#messages[this.#index] as Token[]) {
			if (t === 'e') {
				const kp = this.#fixedE ? {priv: Buffer.from(this.#fixedE), pub: publicOf(this.#fixedE)} : generateKeyPair();
				this.#e = new Secret(kp.priv);
				this.#ePub = kp.pub;
				out.push(kp.pub);
				this.#ss.mixHash(kp.pub);
				if (this.#usesPsk) this.#ss.mixKey(kp.pub);
			} else if (t === 's') {
				out.push(this.#ss.encryptAndHash(this.#sPub));
			} else if (t === 'psk') {
				this.#ss.mixKeyAndHash((this.#psk as Secret).bytes);
			} else {
				this.#ss.mixKey(this.#dh(t));
			}
		}
		out.push(this.#ss.encryptAndHash(payload));
		this.#index++;
		return Buffer.concat(out);
	}

	readMessage(message: Uint8Array): Buffer {
		if (this.myTurn || this.finished) throw new NoiseError('not their turn');
		let m = Buffer.from(message);
		for (const t of this.#messages[this.#index] as Token[]) {
			if (t === 'e') {
				if (m.length < DH_LEN) throw new NoiseError('short message');
				this.re = m.subarray(0, DH_LEN);
				m = m.subarray(DH_LEN);
				this.#ss.mixHash(this.re);
				if (this.#usesPsk) this.#ss.mixKey(this.re);
			} else if (t === 's') {
				const len = DH_LEN + (this.#ss.cs.hasKey() ? 16 : 0);
				if (m.length < len) throw new NoiseError('short message');
				this.rs = this.#ss.decryptAndHash(m.subarray(0, len));
				m = m.subarray(len);
				if (this.#onRemoteStatic && !this.#onRemoteStatic(Buffer.from(this.rs))) throw new NoiseError('unknown remote key');
			} else if (t === 'psk') {
				this.#ss.mixKeyAndHash((this.#psk as Secret).bytes);
			} else {
				this.#ss.mixKey(this.#dh(t));
			}
		}
		const payload = this.#ss.decryptAndHash(m);
		this.#index++;
		return payload;
	}

	/** The transport ciphers: [send, receive] for this side. */
	split(): [CipherState, CipherState] {
		if (!this.finished) throw new NoiseError('handshake not finished');
		const [c1, c2] = this.#ss.split();
		return this.#initiator ? [c1, c2] : [c2, c1];
	}

	get localEphemeralPublic(): Buffer | undefined {
		return this.#ePub;
	}
}
