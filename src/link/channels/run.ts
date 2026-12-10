import type {LineRunner, Logger, StyledBlock, TerminalExit, TerminalSpec} from '../../api.js';
import {ProtocolError, type ChannelHandler, type LinkSession, type Message} from '../session.js';

export const MAX_RUNS = 16;
const ID = /^[A-Za-z0-9-]{1,32}$/;
// One message carries at most this much text or styled JSON; more goes in several.
const CHUNK = 48 * 1024;
const ERROR_CHARS = 2000;

export type RunChannelDeps = {
	/** Runs a program in a terminal the device's app shows (the term channel). */
	terminal?: (device: string, spec: TerminalSpec, signal: AbortSignal) => Promise<TerminalExit>;
	/** The device's current session: output goes there, also after a resume or a fresh session. */
	session: (device: string) => LinkSession | undefined;
	runner: () => LineRunner | undefined;
	log: Logger;
};

type Run = {controller: AbortController};

const only = (m: Message, keys: readonly string[]): void => {
	if (Object.keys(m).some(k => !keys.includes(k))) throw new ProtocolError(`unknown key in ${m.t}`);
};

/** Splits text into pieces of at most CHUNK UTF-8 bytes, on code point boundaries. */
export function chunks(text: string): string[] {
	if (Buffer.byteLength(text) <= CHUNK) return [text];
	const out: string[] = [];
	let cur = '';
	let size = 0;
	for (const ch of text) {
		const n = Buffer.byteLength(ch);
		if (size + n > CHUNK) {
			out.push(cur);
			cur = '';
			size = 0;
		}
		cur += ch;
		size += n;
	}
	if (cur !== '') out.push(cur);
	return out;
}

/** The run channel: console lines from the ui, run in the service as the user; their output, questions and end. */
export function createRunChannel(deps: RunChannelDeps) {
	const runs = new Map<string, Map<string, Run>>();
	const of = (device: string): Map<string, Run> => {
		let m = runs.get(device);
		if (!m) runs.set(device, (m = new Map()));
		return m;
	};
	const send = (device: string, m: Message): void => deps.session(device)?.send(m);

	const start = (m: Message, session: LinkSession): void => {
		only(m, ['t', 'id', 'line']);
		const {id, line} = m;
		if (typeof id !== 'string' || !ID.test(id) || typeof line !== 'string') throw new ProtocolError('bad run');
		const device = session.device;
		const mine = of(device);
		if (mine.has(id)) throw new ProtocolError('a run id in use');
		if (mine.size >= MAX_RUNS) {
			session.send({t: 'done', id, error: {message: `At most ${MAX_RUNS} commands run at once; wait for one to end`, kind: 'limit'}});
			return;
		}
		const runner = deps.runner();
		if (!runner) {
			session.send({t: 'done', id, error: {message: 'The yenapi service is still starting; run it again in a moment', kind: 'failed'}});
			return;
		}
		const run: Run = {controller: new AbortController()};
		mine.set(id, run);
		const io = {
			signal: run.controller.signal,
			print(text: string) {
				for (const part of chunks(String(text))) send(device, {t: 'print', id, text: part});
			},
			printStyled(blocks: readonly StyledBlock[]) {
				let batch: StyledBlock[] = [];
				let size = 0;
				const flush = (): void => {
					if (batch.length > 0) send(device, {t: 'styled', id, blocks: batch});
					batch = [];
					size = 0;
				};
				for (const b of blocks) {
					const n = Buffer.byteLength(JSON.stringify(b));
					if (n > CHUNK) {
						flush();
						send(device, {t: 'print', id, text: '(a styled block too large to show)'});
						continue;
					}
					if (size + n > CHUNK) flush();
					batch.push(b);
					size += n;
				}
				flush();
			},
			...(deps.terminal && {terminal: (spec: TerminalSpec) => deps.terminal!(device, spec, run.controller.signal)}),
			copyToClipboard(text: string): boolean {
				if (Buffer.byteLength(text) > CHUNK) return false;
				send(device, {t: 'clipboard', id, text});
				return true;
			},
		};
		void Promise.resolve()
			.then(() => runner(line, io))
			.then(
				() => send(device, {t: 'done', id}),
				(err: unknown) => {
					const e = err as {message?: unknown; kind?: unknown; exitCode?: unknown} | null;
					const message = String(e?.message ?? err).slice(0, ERROR_CHARS);
					const kind = typeof e?.kind === 'string' ? e.kind : e?.exitCode === 2 ? 'usage' : undefined;
					send(device, {t: 'done', id, error: {message, ...(kind && {kind})}});
				},
			)
			.finally(() => {
				if (mine.get(id) === run) mine.delete(id);
			});
	};

	const cancel = (m: Message, session: LinkSession): void => {
		only(m, ['t', 'id']);
		if (typeof m.id !== 'string' || !ID.test(m.id)) throw new ProtocolError('bad cancel');
		runs.get(session.device)?.get(m.id)?.controller.abort();
	};

	const handlers: Record<string, ChannelHandler> = {run: start, cancel};
	return {
		handlers,
		/** A fresh session: runs still going are announced as lost (their output goes on from here). */
		onFresh(session: LinkSession): void {
			for (const id of runs.get(session.device)?.keys() ?? []) session.send({t: 'run.lost', id});
		},
		/** The device was forgotten: its runs are cancelled. */
		forget(device: string): void {
			for (const r of runs.get(device)?.values() ?? []) r.controller.abort();
			runs.delete(device);
		},
		active: (device: string): string[] => [...(runs.get(device)?.keys() ?? [])],
	};
}
