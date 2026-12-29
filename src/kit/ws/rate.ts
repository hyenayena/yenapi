export type RateLimits = {
	/** Sockets that have not signed in yet: at once in all, and from one address. */
	unauthenticated: number;
	unauthenticatedPerIp: number;
	upgradesPerIpPerMinute: number;
	/** So many failed handshakes within the window block the address for `blockMs`. */
	failedHandshakesPerIp: number;
	failedWindowMs: number;
	blockMs: number;
	/** An address where a peer signed in lately has its own slots: a flood from others cannot keep it out. */
	trustedMs: number;
	trustedIps: number;
	trackedIps: number;
};

export const normalizeIp = (ip: string | undefined): string => (ip ?? 'unknown').replace(/^::ffff:/, '');

/** The rate limits count an IPv6 client by its /64: one host is usually given a whole /64 to pick addresses from. */
export function rateKey(ip: string): string {
	if (!ip.includes(':')) return ip;
	const [head = '', tail] = ip.toLowerCase().split('::');
	const left = head === '' ? [] : head.split(':');
	const right = tail === undefined || tail === '' ? [] : tail.split(':');
	const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
	return `${groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

type Entry = {upgrades: number[]; failures: number[]; blockedUntil: number; open: number};

/** Per-IP counters: upgrades per minute, open unauthenticated sockets, failed handshakes and blocks. */
export class RateGate {
	readonly #ips = new Map<string, Entry>();
	#unauthenticated = 0;
	readonly #trusted = new Map<string, number>();
	readonly #now: () => number;

	readonly #limits: RateLimits;

	constructor(limits: RateLimits, now: () => number = Date.now) {
		this.#limits = limits;
		this.#now = now;
	}

	#entry(addr: string): Entry {
		const ip = rateKey(addr);
		let e = this.#ips.get(ip);
		if (!e) {
			if (this.#ips.size >= this.#limits.trackedIps) {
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
		if (e.upgrades.length >= this.#limits.upgradesPerIpPerMinute) return false;
		if (e.open >= this.#limits.unauthenticatedPerIp) return false;
		if (this.#unauthenticated >= this.#limits.unauthenticated && !this.trusted(ip)) return false;
		e.upgrades.push(now);
		e.open++;
		this.#unauthenticated++;
		return true;
	}

	/** The socket finished its handshake (ok) or closed before it. */
	release(ip: string): void {
		const e = this.#ips.get(rateKey(ip));
		if (e && e.open > 0) e.open--;
		if (this.#unauthenticated > 0) this.#unauthenticated--;
	}

	/** A peer signed in from this IP: it keeps its slots when the shared ones are full. */
	trust(addr: string): void {
		const ip = rateKey(addr);
		this.#trusted.delete(ip);
		if (this.#trusted.size >= this.#limits.trustedIps) this.#trusted.delete(this.#trusted.keys().next().value as string);
		this.#trusted.set(ip, this.#now() + this.#limits.trustedMs);
	}

	trusted(ip: string): boolean {
		const until = this.#trusted.get(rateKey(ip));
		return until !== undefined && until > this.#now();
	}

	fail(ip: string): void {
		const now = this.#now();
		const e = this.#entry(ip);
		e.failures = e.failures.filter(t => now - t < this.#limits.failedWindowMs);
		e.failures.push(now);
		if (e.failures.length >= this.#limits.failedHandshakesPerIp) e.blockedUntil = now + this.#limits.blockMs;
	}
}
