/** `YENA_WEB_PROXY=cloudflare`: yenapi sits behind a Cloudflare Tunnel (or Cloudflare in front of a local proxy). */
export const PROXY_ENV = 'YENA_WEB_PROXY';
/** `YENA_WEB_PROXY_FROM`: the proxy's own addresses (IPs or IPv4 CIDRs, comma-separated), instead of any private one. */
export const PROXY_FROM_ENV = 'YENA_WEB_PROXY_FROM';
export type ServerProxy = 'cloudflare';

// Only a connection from this machine or a private network (the tunnel, Docker's gateway) can be the proxy; anyone
// reaching the port directly from the internet has a public address, so a header they forge is ignored.
const V4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const V6 = /^[0-9a-f:]{2,39}$/i;

const isV4 = (ip: string): boolean => V4.test(ip);
const isV6 = (ip: string): boolean => V6.test(ip) && ip.includes(':') && (ip.match(/::/g) ?? []).length <= 1;
const isIp = (ip: string): boolean => isV4(ip) || isV6(ip);

/** One trusted source: an exact address, or an IPv4 network as a 32-bit base and mask. */
export type ProxySource = {ip: string} | {net: number; mask: number};

let proxy: ServerProxy | undefined;
let sources: readonly ProxySource[] | undefined;

const v4Number = (ip: string): number => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0);

function parseSource(raw: string): ProxySource | undefined {
	const [addr, bits, ...more] = raw.split('/');
	if (addr === undefined || more.length > 0) return undefined;
	if (bits === undefined) return isIp(addr) ? {ip: addr.toLowerCase()} : undefined;
	if (!isV4(addr) || !/^\d{1,2}$/.test(bits) || Number(bits) > 32) return undefined;
	const mask = Number(bits) === 0 ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0;
	return {net: (v4Number(addr) & mask) >>> 0, mask};
}

export function readProxy(env: Readonly<Record<string, string | undefined>>): {proxy?: ServerProxy; from?: ProxySource[]} | {error: string} {
	const raw = env[PROXY_ENV];
	const rawFrom = env[PROXY_FROM_ENV];
	let from: ProxySource[] | undefined;
	if (rawFrom !== undefined && rawFrom.trim() !== '') {
		from = [];
		for (const part of rawFrom.split(',').map(p => p.trim()).filter(p => p !== '')) {
			const source = parseSource(part);
			if (!source) return {error: `Invalid ${PROXY_FROM_ENV} (IPs or IPv4 CIDRs, comma-separated): ${part.slice(0, 64)}`};
			from.push(source);
		}
	}
	if (raw === undefined || raw === '') return from ? {error: `${PROXY_FROM_ENV} needs ${PROXY_ENV}`} : {};
	if (raw === 'cloudflare') return {proxy: raw, ...(from && {from})};
	return {error: `Invalid ${PROXY_ENV} (cloudflare, or unset)`};
}

export function configureProxy(p: ServerProxy | undefined, from?: readonly ProxySource[]): void {
	proxy = p;
	sources = from;
}

function listed(ip: string, list: readonly ProxySource[]): boolean {
	const low = ip.toLowerCase();
	return list.some(s => ('ip' in s ? s.ip === low : isV4(ip) && ((v4Number(ip) & s.mask) >>> 0) === s.net));
}

type Req = {headers: Readonly<Record<string, string | string[] | undefined>>; socket: {remoteAddress?: string}};

const peerOf = (req: Req): string => (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');

/** 127/8, 10/8, 172.16/12, 192.168/16, ::1 and fc00::/7. */
function near(ip: string): boolean {
	if (isV4(ip)) {
		const [a, b] = ip.split('.').map(Number) as [number, number];
		return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
	}
	if (!isV6(ip)) return false;
	const low = ip.toLowerCase();
	return low === '::1' || /^f[cd][0-9a-f]{0,2}:/.test(low);
}

const one = (v: string | string[] | undefined): string | undefined => (typeof v === 'string' ? v.trim() : undefined);

/** Did this request come through the configured proxy? Its listed addresses when given, else any private one. */
export const fromProxy = (req: Req): boolean => proxy !== undefined && (sources ? listed(peerOf(req), sources) : near(peerOf(req)));

/** The client's address: the proxy's `CF-Connecting-IP` when the request came through it, else the socket's peer. */
export function clientAddress(req: Req): string {
	if (fromProxy(req)) {
		const ip = one(req.headers['cf-connecting-ip'])?.replace(/^::ffff:/, '');
		if (ip !== undefined && isIp(ip)) return ip;
	}
	return peerOf(req);
}

/** The client reached yenapi over HTTPS (the proxy says so), so cookies may be marked Secure. */
export const viaHttps = (req: Req): boolean => fromProxy(req) && one(req.headers['x-forwarded-proto'])?.toLowerCase() === 'https';
