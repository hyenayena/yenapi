import {readProxy, type ProxySource, type ServerProxy} from './proxy.js';

// One port for the ui link (/ui), module pages and module WebSocket endpoints such as /doer.
export const DEFAULT_PORT = 80;
export const PORT_ENV = 'YENA_WEB_PORT';
/** The address people, uis and doers reach yenapi at, e.g. https://yena.example.com behind a Cloudflare Tunnel. */
export const URL_ENV = 'YENA_WEB_URL';
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;
// Inside the container; compose decides which host interfaces publish it.
export const BIND = '0.0.0.0';

export function originFor(port: number): string {
	return port === 80 ? 'http://127.0.0.1' : `http://127.0.0.1:${port}`;
}

export type ServerConfig = {port: number; url?: string; proxy?: ServerProxy; from?: ProxySource[]};

/** `YENA_WEB_URL`: http(s)://<host>[:port], no path, query or user; the host lowercased, a trailing slash dropped. */
export function readUrl(raw: string | undefined): {url?: string} | {error: string} {
	if (raw === undefined || raw === '') return {};
	const m = /^(https?):\/\/([^/?#@\s]+)\/?$/i.exec(raw.trim());
	const host = m?.[2]?.toLowerCase();
	if (!m || host === undefined || !HOST.test(host)) return {error: `Invalid ${URL_ENV} (http(s)://<host>[:port], no path)`};
	return {url: `${(m[1] as string).toLowerCase()}://${host}`};
}

export function readServerConfig(env: Readonly<Record<string, string | undefined>>): ServerConfig | {error: string} {
	const u = readUrl(env[URL_ENV]);
	if ('error' in u) return u;
	const proxied = readProxy(env);
	if ('error' in proxied) return proxied;
	const raw = env[PORT_ENV];
	let port = DEFAULT_PORT;
	if (raw !== undefined && raw !== '') {
		if (!/^\d{1,5}$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) return {error: `Invalid ${PORT_ENV} (a port from 1 to 65535)`};
		port = Number(raw);
	}
	return {port, ...u, ...(proxied.proxy && {proxy: proxied.proxy}), ...(proxied.from && {from: proxied.from})};
}

/** Where links point: YENA_WEB_URL when set, else this machine's loopback address. */
export const baseUrlOf = (c: ServerConfig): string => c.url ?? originFor(c.port);
