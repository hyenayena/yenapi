import {randomBytes} from 'node:crypto';
import {LIMITS} from './limits.js';
import {Secret} from '../kit/noise/primitives.js';

export type PendingPairing = {name: string; psk: Secret; expires: number};

/** Pairing codes made by `./yenapi pair`, kept only in the service's memory: each works once, for 10 minutes. */
export class Pairings {
	readonly #pending = new Map<string, PendingPairing>();
	readonly #now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	#sweep(): void {
		const now = this.#now();
		for (const [id, p] of this.#pending) if (p.expires <= now) this.#pending.delete(id);
	}

	/** A new pending pairing; the oldest is dropped when too many wait. */
	create(name: string): {id: Buffer; psk: Buffer; expires: number} {
		this.#sweep();
		if ([...this.#pending.values()].some(p => p.name === name)) throw new Error(`A pairing code for ${name} is already waiting (run pair again after it expires, or use another name)`);
		while (this.#pending.size >= LIMITS.pendingCodes) this.#pending.delete(this.#pending.keys().next().value as string);
		const id = randomBytes(8);
		const psk = randomBytes(32);
		const expires = this.#now() + LIMITS.codeMs;
		this.#pending.set(id.toString('hex'), {name, psk: new Secret(psk), expires});
		return {id, psk, expires};
	}

	/** Looks a pairing id up and removes it: a second try with the same code finds nothing. */
	take(id: Uint8Array): PendingPairing | undefined {
		this.#sweep();
		const key = Buffer.from(id).toString('hex');
		const p = this.#pending.get(key);
		this.#pending.delete(key);
		return p;
	}

	names(): string[] {
		this.#sweep();
		return [...this.#pending.values()].map(p => p.name);
	}
}
