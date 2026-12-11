import type {Logger, TerminalExit, TerminalSpec} from '../../api.js';
import {spawnPty, type Pty, type PtySpec} from '../pty/pty.js';
import {ProtocolError, type ChannelHandler, type LinkSession, type Message} from '../session.js';

// Raw bytes per term.out: base64 of 32 KiB stays well inside one message.
const OUT_CHUNK = 32 * 1024;
const IN_MAX = 64 * 1024;
const SIZE_WAIT_MS = 10_000;
/** A program whose app stays away this long (the session's own keep time) is ended: nobody can see or stop it. */
export const AWAY_MS = 5 * 60_000;
const SWEEP_MS = 30_000;
const ID = /^[A-Za-z0-9-]{1,32}$/;

export type TermChannelDeps = {
	session: (device: string) => LinkSession | undefined;
	log: Logger;
	spawn?: (spec: PtySpec) => Pty;
	now?: () => number;
};

type Term = {id: string; pty?: Pty; sized?: (size: {cols: number; rows: number}) => void; awaySince?: number};

const size = (m: Message): {cols: number; rows: number} => {
	const {cols, rows} = m;
	if (!Number.isInteger(cols) || !Number.isInteger(rows) || (cols as number) < 1 || (rows as number) < 1 || (cols as number) > 1000 || (rows as number) > 1000) throw new ProtocolError('bad term.size');
	return {cols: cols as number, rows: rows as number};
};

/** The term channel: one program at a time per device in a pseudo-terminal, its screen in the yena app. */
export function createTermChannel(deps: TermChannelDeps) {
	const terms = new Map<string, Term>();
	const spawn = deps.spawn ?? spawnPty;
	const now = deps.now ?? Date.now;
	let next = 0;

	/** Ends programs whose app has been away longer than AWAY_MS. */
	function sweep(): void {
		for (const [device, t] of terms) {
			if (deps.session(device)?.connected) {
				t.awaySince = undefined;
				continue;
			}
			t.awaySince ??= now();
			if (now() - t.awaySince > AWAY_MS) {
				deps.log.info('link terminal ended: the app stayed away', {device});
				t.pty?.kill();
			}
		}
	}
	const timer = setInterval(sweep, SWEEP_MS);
	timer.unref();

	/** Runs `spec` in a terminal the device's app shows; resolves when the program ends. */
	async function open(device: string, spec: TerminalSpec, signal?: AbortSignal, run?: string): Promise<TerminalExit> {
		if (terms.has(device)) throw Object.assign(new Error('A terminal is already open in the yena app; close it first'), {kind: 'failed'});
		const session = deps.session(device);
		if (!session) throw Object.assign(new Error('The yena app is not connected'), {kind: 'failed'});
		const term: Term = {id: `t${++next}`};
		terms.set(device, term);
		const send = (m: Message): void => deps.session(device)?.send(m);
		try {
			const first = await new Promise<{cols: number; rows: number}>((resolve, reject) => {
				const timer = setTimeout(() => reject(Object.assign(new Error('The yena app did not open a terminal'), {kind: 'failed'})), SIZE_WAIT_MS);
				timer.unref();
				term.sized = s => {
					clearTimeout(timer);
					resolve(s);
				};
				send({t: 'term', id: term.id, op: 'open', ...(run !== undefined && {run})});
			});
			if (signal?.aborted) return {signal: 'SIGHUP'};
			const pty = spawn({...spec, cols: first.cols, rows: first.rows});
			term.pty = pty;
			term.sized = s => pty.resize(s.cols, s.rows);
			pty.onData(d => {
				for (let i = 0; i < d.length; i += OUT_CHUNK) send({t: 'term.out', id: term.id, b64: d.subarray(i, i + OUT_CHUNK).toString('base64')});
			});
			const onAbort = (): void => pty.kill();
			signal?.addEventListener('abort', onAbort);
			const exit = await pty.exited;
			signal?.removeEventListener('abort', onAbort);
			send({t: 'term.exit', id: term.id, ...exit});
			deps.log.info('link terminal ended', {device, ...exit});
			return exit;
		} finally {
			if (terms.get(device) === term) terms.delete(device);
		}
	}

	const current = (m: Message, session: LinkSession): Term | undefined => {
		if (typeof m.id !== 'string' || !ID.test(m.id)) throw new ProtocolError(`bad ${m.t}`);
		const t = terms.get(session.device);
		return t && t.id === m.id ? t : undefined;
	};
	const only = (m: Message, keys: string[]): void => {
		if (Object.keys(m).some(k => !keys.includes(k))) throw new ProtocolError(`unknown key in ${m.t}`);
	};

	const handlers: Record<string, ChannelHandler> = {
		'term.size': (m, session) => {
			only(m, ['t', 'id', 'cols', 'rows']);
			const s = size(m);
			current(m, session)?.sized?.(s);
		},
		'term.in': (m, session) => {
			only(m, ['t', 'id', 'b64']);
			if (typeof m.b64 !== 'string' || m.b64.length > (IN_MAX * 4) / 3 + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(m.b64)) throw new ProtocolError('bad term.in');
			current(m, session)?.pty?.write(Buffer.from(m.b64, 'base64'));
		},
		'term.close': (m, session) => {
			only(m, ['t', 'id']);
			current(m, session)?.pty?.kill();
		},
	};

	return {
		handlers,
		open,
		sweep,
		/** A fresh session: the app redraws the terminal by sending its size again. */
		onFresh(session: LinkSession): void {
			const t = terms.get(session.device);
			if (t) session.send({t: 'term.lost', id: t.id});
		},
		forget(device: string): void {
			terms.get(device)?.pty?.kill();
		},
	};
}
