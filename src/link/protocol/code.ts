import {createHash} from 'node:crypto';

export const PREFIX = 'YL1-';
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const DOMAIN = Buffer.from('yena link code v1\0', 'binary');
const URL_MAX = 200;
const DEFAULT_PATH = '/ui';
const FIXED = 1 + 32 + 32 + 8 + 4 + 1;

/** What a pairing code carries (protocol/README.md § Pairing code). */
export type Pairing = {apiPub: Buffer; psk: Buffer; id: Buffer; expires: number; url: string};

const checksum = (payload: Uint8Array): Buffer => createHash('sha256').update(DOMAIN).update(payload).digest().subarray(0, 4);

export function base32Encode(bytes: Uint8Array): string {
	let acc = 0;
	let bits = 0;
	let out = '';
	for (const b of bytes) {
		acc = (acc << 8) | b;
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			out += ALPHABET[(acc >> bits) & 31];
		}
		acc &= (1 << bits) - 1;
	}
	if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
	return out;
}

export function base32Decode(text: string): Buffer {
	let acc = 0;
	let bits = 0;
	const out: number[] = [];
	for (const raw of text) {
		const c = raw.toUpperCase().replace('O', '0').replace(/[IL]/, '1');
		const v = ALPHABET.indexOf(c);
		if (v < 0) throw new Error('a character that is not in the code alphabet');
		acc = (acc << 5) | v;
		bits += 5;
		if (bits >= 8) {
			bits -= 8;
			out.push((acc >> bits) & 0xff);
		}
		acc &= (1 << bits) - 1;
	}
	if (acc !== 0) throw new Error('stray bits at the end');
	return Buffer.from(out);
}

/** ws:// or wss://, a host, no query, fragment, user or spaces; the host lowercased; no path means /ui. */
export function normalizeUrl(url: string): string {
	const t = url.trim();
	const at = t.indexOf('://');
	if (at < 0) throw new Error('the URL needs ws:// or wss://');
	const scheme = t.slice(0, at).toLowerCase();
	const rest = t.slice(at + 3);
	if (scheme !== 'ws' && scheme !== 'wss') throw new Error('the URL needs ws:// or wss://');
	if (/[?#@\\\s]/.test(rest) || [...rest].some(c => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)) throw new Error('the URL may not hold a query, fragment, user name, backslash or spaces');
	const slash = rest.indexOf('/');
	const authority = slash < 0 ? rest : rest.slice(0, slash);
	const path = slash < 0 ? '' : rest.slice(slash);
	if (authority === '' || authority.startsWith(':')) throw new Error('the URL needs a host');
	const out = `${scheme}://${authority.toLowerCase()}${path === '' || path === '/' ? DEFAULT_PATH : path}`;
	if (Buffer.byteLength(out) > URL_MAX) throw new Error(`the URL is longer than ${URL_MAX} bytes`);
	return out;
}

/** The link URL for a web address: http → ws, https → wss, path /ui. */
export const linkUrlOf = (base: string): string => normalizeUrl(base.replace(/^http(s?):\/\//i, (_m, s: string) => `ws${s}://`));

export function encodeCode(p: Pairing): string {
	if (p.apiPub.length !== 32 || p.psk.length !== 32 || p.id.length !== 8) throw new Error('bad key, PSK or id length');
	if (!Number.isInteger(p.expires) || p.expires < 0 || p.expires > 0xffffffff) throw new Error('bad expiry');
	const url = Buffer.from(normalizeUrl(p.url), 'utf8');
	const head = Buffer.alloc(FIXED);
	head[0] = 1;
	p.apiPub.copy(head, 1);
	p.psk.copy(head, 33);
	p.id.copy(head, 65);
	head.writeUInt32BE(p.expires, 73);
	head[77] = url.length;
	const payload = Buffer.concat([head, url]);
	const text = base32Encode(Buffer.concat([payload, checksum(payload)]));
	return PREFIX + (text.match(/.{1,8}/g) ?? []).join('-');
}

/** Parses a pasted code; throws with a short reason. */
export function parseCode(code: string): Pairing {
	const t = code.trim();
	if (t.slice(0, PREFIX.length).toUpperCase() !== PREFIX) throw new Error('not a yena link pairing code (YL1-…)');
	const bytes = base32Decode(t.slice(PREFIX.length).replace(/[- ]/g, ''));
	if (bytes.length < FIXED + 1 + 4) throw new Error('the code is too short');
	const payload = bytes.subarray(0, bytes.length - 4);
	if (!checksum(payload).equals(bytes.subarray(bytes.length - 4))) throw new Error('the checksum does not match (a typo?)');
	if (payload[0] !== 1) throw new Error('an unknown code version');
	const urlLen = payload[77] as number;
	if (payload.length !== FIXED + urlLen || urlLen === 0 || urlLen > URL_MAX) throw new Error('a malformed code');
	const url = payload.subarray(FIXED).toString('utf8');
	let normal: string | undefined;
	try {
		normal = normalizeUrl(url);
	} catch {
		normal = undefined;
	}
	if (normal !== url) throw new Error('the code names an address that is not a ws:// or wss:// URL');
	return {apiPub: Buffer.from(payload.subarray(1, 33)), psk: Buffer.from(payload.subarray(33, 65)), id: Buffer.from(payload.subarray(65, 73)), expires: payload.readUInt32BE(73), url};
}
