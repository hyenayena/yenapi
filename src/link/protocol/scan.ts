const SCAN_CARRY = 512;

type Pattern = {id: string; re: RegExp; entropy?: true};

// The doer protocol's patterns, ids and shapes (modules/doer/protocol/README.md); the yena ui has the same file.
const PATTERNS: Pattern[] = [
	{id: 'pem-private-key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/},
	{id: 'aws-access-key', re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/},
	{id: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,})/},
	{id: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/},
	{id: 'openai-key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/},
	{id: 'slack-token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/},
	{id: 'slack-webhook', re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,}/},
	{id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}/},
	{id: 'stripe-live-key', re: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}/},
	{id: 'npm-token', re: /\bnpm_[A-Za-z0-9]{36}/},
	{id: 'generic-secret', re: /(?:key|secret|token|passw(?:or)?d|auth)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?([A-Za-z0-9+/=_-]{20,})/gi, entropy: true},
];

function entropy(s: string): number {
	const counts = new Map<string, number>();
	for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
	let e = 0;
	for (const n of counts.values()) {
		const p = n / s.length;
		e -= p * Math.log2(p);
	}
	return e;
}

export function scanText(text: string): string | undefined {
	for (const p of PATTERNS) {
		if (p.entropy) {
			p.re.lastIndex = 0;
			for (const m of text.matchAll(p.re)) if (m[1] !== undefined && entropy(m[1]) >= 3.5) return p.id;
		} else if (p.re.test(text)) return p.id;
	}
	return undefined;
}

/** Scans chunks of a stream; the last 512 bytes of each key carry over, so a secret split across chunks is seen. */
export class StreamScanner {
	readonly #carry = new Map<string, Buffer>();

	scan(key: string, chunk: Uint8Array): string | undefined {
		const buf = Buffer.concat([this.#carry.get(key) ?? Buffer.alloc(0), chunk]);
		const hit = scanText(buf.toString('utf8'));
		this.#carry.set(key, buf.subarray(Math.max(0, buf.length - SCAN_CARRY)));
		return hit;
	}

	forget(prefix: string): void {
		for (const k of this.#carry.keys()) if (k.startsWith(prefix)) this.#carry.delete(k);
	}
}

/** Terminal streams are not scanned (decision: they carry what the user runs there); acks carry nothing. */
const UNSCANNED = new Set(['term.in', 'term.out', 'ack', 'rekey']);
const STREAMED = ['text', 'line'] as const;

/**
 * Scans one link message: its whole JSON, and its streamed text (`text`, `line`) with a carry-over per run or
 * tunnel, so a secret split between two pieces is still seen. The pattern id of a hit, or undefined.
 */
export function scanMessage(scanner: StreamScanner, dir: 'in' | 'out', m: {t: string; [k: string]: unknown}): string | undefined {
	if (UNSCANNED.has(m.t)) return undefined;
	const whole = scanText(JSON.stringify(m));
	if (whole) return whole;
	const owner = typeof m.id === 'string' ? m.id : m.t;
	for (const f of STREAMED) {
		const v = m[f];
		if (typeof v === 'string') {
			const hit = scanner.scan(`${dir}/${owner}/${f}`, Buffer.from(v));
			if (hit) return hit;
		}
	}
	if (m.t === 'done') for (const d of ['in', 'out']) scanner.forget(`${d}/${owner}/`);
	return undefined;
}
