/**
 * The one list of what a secret looks like. `scan` is the exact shape the doer and app protocols name (their other
 * sides, yenadoer and the yena app, hold the same ids and shapes): a message with one is refused. `mask` is looser, for
 * text that is only shown or logged: there a false hit costs a word, a miss a key.
 */
type Shape = {id: string; mask?: RegExp; scan?: RegExp};

const SHAPES: readonly Shape[] = [
	{id: 'pem-private-key', scan: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/, mask: /-----BEGIN [A-Z0-9 ]{0,30}PRIVATE KEY(?: BLOCK)?-----(?:(?!-----END )[\s\S]){0,16384}(?:-----END [A-Z0-9 ]{0,30}PRIVATE KEY(?: BLOCK)?-----)?/g},
	{id: 'aws-access-key', scan: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/, mask: /(?:AKIA|ASIA)[0-9A-Z]{16}/g},
	{id: 'github-token', scan: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,})/, mask: /gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}/g},
	{id: 'anthropic-key', scan: /\bsk-ant-[A-Za-z0-9_-]{20,}/, mask: /sk-ant-[A-Za-z0-9_-]{8,}/g},
	{id: 'openai-key', scan: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/, mask: /\bsk-(?:proj-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20,})/g},
	{id: 'slack-token', scan: /\bxox[abposr]-[A-Za-z0-9-]{10,}/, mask: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g},
	{id: 'slack-webhook', scan: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,}/, mask: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,}/g},
	{id: 'google-api-key', scan: /\bAIza[0-9A-Za-z_-]{35}/, mask: /AIza[0-9A-Za-z_-]{30,}|\bAQ\.[0-9A-Za-z._-]{20,}/g},
	{id: 'stripe-live-key', scan: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}/, mask: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}/g},
	{id: 'npm-token', scan: /\bnpm_[A-Za-z0-9]{36}/, mask: /\bnpm_[A-Za-z0-9]{36}/g},
	{id: 'xai-key', mask: /\bxai-[A-Za-z0-9_-]{20,}/g},
	{id: 'elevenlabs-key', mask: /\bsk_[0-9a-f]{40,}/g},
	{id: 'jwt', mask: /eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g},
];

const REDACTED = '[redacted]';

/** Replaces everything that looks like a key, a token or a private key. For what a chat shows. */
export function maskKeys(text: string, mark = REDACTED): string {
	let out = text;
	for (const s of SHAPES) if (s.mask) out = out.replace(s.mask, mark);
	return out;
}

/** `maskKeys`, and also what stands where a secret does: after `Bearer`, `password=` and in a URL. For the logs. */
export function maskSecrets(text: string): string {
	return maskKeys(text)
		.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{1,512}/gi, `$1 ${REDACTED}`)
		.replace(/((?:token|secret|password|passwd|api[_-]?key|authorization|cookie)[A-Za-z0-9_-]{0,20})(["']?\s*[=:]\s*["']?)([^\r\n]{1,1024})/gi, (match, key: string, sep: string, value: string) =>
			/tokens$/i.test(key) && /^\d/.test(value) ? match : `${key}${sep}${REDACTED}`,
		)
		.replace(/\b([a-z][a-z0-9+.-]{0,20}:\/\/)([^\s/@?#]{1,256})@/gi, (match, scheme: string, userinfo: string) => (userinfo === 'git' ? match : `${scheme}${REDACTED}@`));
}

const MODEL_KEY = /API_?KEY$|_AUTH_TOKEN$|_OAUTH_(?:REFRESH_)?TOKEN$/i;

/** The environment without the keys of models, whichever model they are for: a child process of yena's own has no use for them. */
export function withoutModelKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(env).filter(([name]) => !MODEL_KEY.test(name)));
}

const GENERIC = /(?:key|secret|token|passw(?:or)?d|auth)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?([A-Za-z0-9+/=_-]{20,})/gi;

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

/** The id of the first secret in a protocol message, or undefined. */
export function scanText(text: string): string | undefined {
	for (const s of SHAPES) if (s.scan?.test(text)) return s.id;
	for (const m of text.matchAll(GENERIC)) if (entropy(m[1] as string) >= 3.5) return 'generic-secret';
	return undefined;
}

const SCAN_CARRY = 512;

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
