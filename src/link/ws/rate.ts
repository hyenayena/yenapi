import {LIMITS} from '../limits.js';

export const normalizeIp = (ip: string | undefined): string => (ip ?? 'unknown').replace(/^::ffff:/, '');

type Entry = {upgrades: number[]; failures: number[]; blockedUntil: number; open: number};

/** Per-IP counters: upgrades per minute, open unauthenticated sockets, failed handshakes and blocks. */
export class RateGate {
	readonly #ips = new Map<string, Entry>();
	#unauthenticated = 0;
	readonly #trusted = new Map<string, number>();
	readonly #now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	#entry(ip: string): Entry {
		let e = this.#ips.get(ip);
		if (!e) {
			if (this.#ips.size >= LIMITS.trackedIps) {
				const oldest = this.#ips.keys().next().value;
				if (oldest !== undefined) this.#ips.delete(oldest);
			}
			e = {upgrades: [], failures: [], blockedUntil: 0, open: 0};
			this.#ips.set(ip, e);
		}
		return e;
	}

	/** May this IP open one more unauthenticated socket now? Counts it when yes. */
	admit(ip: string): boolean {
		const now = this.#now();
		const e = this.#entry(ip);
		if (e.blockedUntil > now) return false;
		e.upgrades = e.upgrades.filter(t => now - t < 60_000);
		if (e.upgrades.length >= LIMITS.upgradesPerIpPerMinute) return false;
		if (e.open >= LIMITS.unauthenticatedPerIp) return false;
		if (this.#unauthenticated >= LIMITS.unauthenticated && !this.trusted(ip)) return false;
		e.upgrades.push(now);
		e.open++;
		this.#unauthenticated++;
		return true;
	}

	/** The socket finished its handshake (ok) or closed before it. */
	release(ip: string): void {
		const e = this.#ips.get(ip);
		if (e && e.open > 0) e.open--;
		if (this.#unauthenticated > 0) this.#unauthenticated--;
	}

	/** A ui signed in from this IP: it keeps its slots when the shared ones are full. */
	trust(ip: string): void {
		this.#trusted.delete(ip);
		if (this.#trusted.size >= LIMITS.trustedIps) this.#trusted.delete(this.#trusted.keys().next().value as string);
		this.#trusted.set(ip, this.#now() + LIMITS.trustedMs);
	}

	trusted(ip: string): boolean {
		const until = this.#trusted.get(ip);
		return until !== undefined && until > this.#now();
	}

	fail(ip: string): void {
		const now = this.#now();
		const e = this.#entry(ip);
		e.failures = e.failures.filter(t => now - t < LIMITS.failedWindowMs);
		e.failures.push(now);
		if (e.failures.length >= LIMITS.failedHandshakesPerIp) e.blockedUntil = now + LIMITS.blockMs;
	}
}
