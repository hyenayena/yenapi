import type {Dialog, LineRunner, Logger, PromptRequest, StyledBlock, TerminalExit, TerminalSpec, ViewSpec} from '../../api.js';
import {ProtocolError, type ChannelHandler, type LinkSession, type Message} from '../session.js';

export const MAX_RUNS = 16;
const ID = /^[A-Za-z0-9-]{1,32}$/;
// One message carries at most this much text or styled JSON; more goes in several.
const CHUNK = 48 * 1024;
const ERROR_CHARS = 2000;
export const MAX_QUESTIONS = 4;
const QUESTION_CHARS = 600;
const LABEL_CHARS = 200;
const VALUE_BYTES = 16 * 1024;
export const EDIT_BYTES = 1024 * 1024;
export const VIEW_BYTES = 1024 * 1024;
const VIEW_KINDS: readonly ViewSpec['kind'][] = ['chat', 'module'];
const MAX_CHOICES = 50;
const FILE_NAME = /^[A-Za-z0-9._-]{1,64}$/;
export const SECRET_LOST = 'The connection dropped while the secret was on its way; run the command again';

export type RunChannelDeps = {
	/** Runs a program in a terminal the device's app shows (the term channel). */
	terminal?: (device: string, spec: TerminalSpec, signal: AbortSignal, run?: string) => Promise<TerminalExit>;
	/** The device's current session: output goes there, also after a resume or a fresh session. */
	session: (device: string) => LinkSession | undefined;
	runner: () => LineRunner | undefined;
	log: Logger;
};

type Question = {
	q: string;
	kind: 'ask' | 'prompt' | 'edit' | 'view';
	prompt?: PromptRequest;
	/** Sent again to a fresh session (the app dropped what it showed). */
	frames: Message[];
	edited?: string;
	resolve(value: unknown): void;
	reject(err: Error): void;
};
/** `ended`: the secret scanner stopped it; its done went out, the rest of its output goes nowhere. */
type Run = {controller: AbortController; questions: Map<string, Question>; nextQ: number; ended?: boolean};

export const blockedMessage = (pattern: string): string => `The secret scanner stopped this command (${pattern}): a secret does not travel to or from the app; type secrets where a command asks for them`;

const failed = (message: string): Error => Object.assign(new Error(message), {kind: 'failed'});

function checkPrompt(req: PromptRequest): PromptRequest {
	const {kind, label, initial, choices, expect} = req ?? ({} as PromptRequest);
	if (!['text', 'secret', 'typed', 'choice'].includes(kind)) throw new Error('A prompt kind is text, secret, typed or choice');
	if (typeof label !== 'string' || label.length > LABEL_CHARS) throw new Error(`A prompt label is at most ${LABEL_CHARS} characters`);
	if (initial !== undefined && (typeof initial !== 'string' || jsonBytes(initial) > VALUE_BYTES)) throw new Error('A prompt initial value is at most 16 KiB');
	if (kind === 'choice' && (!Array.isArray(choices) || choices.length === 0 || choices.length > MAX_CHOICES || choices.some(c => typeof c !== 'string' || c.length > LABEL_CHARS))) throw new Error(`A choice prompt has 1 to ${MAX_CHOICES} choices`);
	if (kind === 'typed' && (typeof expect !== 'string' || expect === '' || expect.length > 64)) throw new Error('A typed prompt names the text to type (1 to 64 characters)');
	return {kind, label, ...(initial !== undefined && kind !== 'secret' && {initial}), ...(kind === 'choice' && {choices: [...(choices as string[])]}), ...(kind === 'typed' && {expect})};
}

const only = (m: Message, keys: readonly string[]): void => {
	if (Object.keys(m).some(k => !keys.includes(k))) throw new ProtocolError(`unknown key in ${m.t}`);
};

/** The bytes `text` takes inside a JSON message: escapes count (a control character is six bytes there). */
export const jsonBytes = (text: string): number => Buffer.byteLength(JSON.stringify(text)) - 2;

/** Splits text into pieces whose JSON takes at most CHUNK bytes, on code point boundaries. */
export function chunks(text: string): string[] {
	if (jsonBytes(text) <= CHUNK) return [text];
	const out: string[] = [];
	let cur = '';
	let size = 0;
	for (const ch of text) {
		const n = jsonBytes(ch);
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
		const run: Run = {controller: new AbortController(), questions: new Map(), nextQ: 0};
		const out = (m: Message): void => {
			if (!run.ended) send(device, m);
		};
		mine.set(id, run);
		run.controller.signal.addEventListener('abort', () => {
			for (const question of run.questions.values()) question.reject(failed('The command was cancelled'));
			run.questions.clear();
		});
		const ask = <T>(kind: Question['kind'], frames: (q: string) => Message[], extra: Partial<Question> = {}): Promise<T> => {
			if (run.controller.signal.aborted) return Promise.reject(failed('The command was cancelled'));
			if (run.questions.size >= MAX_QUESTIONS) return Promise.reject(new Error(`At most ${MAX_QUESTIONS} questions wait at once`));
			const q = `q${++run.nextQ}`;
			return new Promise<T>((resolve, reject) => {
				const question: Question = {
					q,
					kind,
					frames: frames(q),
					...extra,
					resolve: v => {
						run.questions.delete(q);
						resolve(v as T);
					},
					reject: e => {
						run.questions.delete(q);
						reject(e);
					},
				};
				run.questions.set(q, question);
				for (const f of question.frames) out(f);
			});
		};
		const dialog: Dialog = {
			ask(question) {
				if (typeof question !== 'string' || question.length > QUESTION_CHARS) return Promise.reject(new Error(`A question is at most ${QUESTION_CHARS} characters`));
				return ask<boolean>('ask', q => [{t: 'ask', id, q, question}]);
			},
			prompt(req) {
				let checked: PromptRequest;
				try {
					checked = checkPrompt(req);
				} catch (err) {
					return Promise.reject(err);
				}
				return ask<string | undefined>('prompt', q => [{t: 'prompt', id, q, ...checked}], {prompt: checked});
			},
			edit(name, text) {
				if (typeof name !== 'string' || !FILE_NAME.test(name)) return Promise.reject(new Error('An edit file name is 1 to 64 characters: letters, digits, . _ -'));
				if (typeof text !== 'string' || Buffer.byteLength(text) > EDIT_BYTES) return Promise.reject(new Error('An edited text is at most 1 MiB'));
				return ask<string | undefined>('edit', q => {
					const parts = chunks(text);
					return parts.map((part, i) => ({t: 'edit', id, q, name, text: part, ...(i < parts.length - 1 && {more: true})}));
				});
			},
		};
		const io = {
			signal: run.controller.signal,
			print(text: string) {
				for (const part of chunks(String(text))) out({t: 'print', id, text: part});
			},
			printStyled(blocks: readonly StyledBlock[]) {
				let batch: StyledBlock[] = [];
				let size = 0;
				const flush = (): void => {
					if (batch.length > 0) out({t: 'styled', id, blocks: batch});
					batch = [];
					size = 0;
				};
				for (const b of blocks) {
					const n = Buffer.byteLength(JSON.stringify(b));
					if (n > CHUNK) {
						flush();
						out({t: 'print', id, text: '(a styled block too large to show)'});
						continue;
					}
					if (size + n > CHUNK) flush();
					batch.push(b);
					size += n;
				}
				flush();
			},
			...(deps.terminal && {terminal: (spec: TerminalSpec) => deps.terminal!(device, spec, run.controller.signal, id)}),
			dialog,
			view(spec: ViewSpec): Promise<void> {
				const data = typeof spec === 'object' && spec !== null ? JSON.stringify(spec.data ?? null) : '';
				if (!VIEW_KINDS.includes(spec?.kind) || !data.startsWith('{')) return Promise.reject(new Error('A view is a kind (chat or module) with its data as an object'));
				if (Buffer.byteLength(data) > VIEW_BYTES) return Promise.reject(new Error('A view\'s data is at most 1 MiB'));
				return ask<void>('view', q => {
					const parts = chunks(data);
					return parts.map((part, i) => ({t: 'view', id, q, kind: spec.kind, data: part, ...(i < parts.length - 1 && {more: true})}));
				});
			},
			copyToClipboard(text: string): boolean {
				if (jsonBytes(text) > CHUNK) return false;
				out({t: 'clipboard', id, text});
				return true;
			},
		};
		void Promise.resolve()
			.then(() => runner(line, io))
			.then(
				() => out({t: 'done', id}),
				(err: unknown) => {
					const e = err as {message?: unknown; kind?: unknown; exitCode?: unknown} | null;
					const message = String(e?.message ?? err).slice(0, ERROR_CHARS);
					const kind = typeof e?.kind === 'string' ? e.kind : e?.exitCode === 2 ? 'usage' : undefined;
					out({t: 'done', id, error: {message, ...(kind && {kind})}});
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

	/** The open question `q` of run `id`, if it is still waiting and of this kind. */
	const waiting = (m: Message, session: LinkSession, kind: Question['kind']): Question | undefined => {
		if (typeof m.id !== 'string' || !ID.test(m.id) || typeof m.q !== 'string' || !/^q\d{1,9}$/.test(m.q)) throw new ProtocolError(`bad ${m.t}`);
		const question = runs.get(session.device)?.get(m.id)?.questions.get(m.q);
		if (question && question.kind !== kind) throw new ProtocolError(`${m.t} to a question of another kind`);
		return question;
	};

	const answer: ChannelHandler = (m, session) => {
		only(m, ['t', 'id', 'q', 'yes']);
		if (typeof m.yes !== 'boolean') throw new ProtocolError('bad answer');
		waiting(m, session, 'ask')?.resolve(m.yes);
	};

	const reply: ChannelHandler = (m, session, meta) => {
		only(m, ['t', 'id', 'q', 'value', 'cancel']);
		if (m.cancel !== undefined && m.cancel !== true) throw new ProtocolError('bad reply');
		if (m.value !== undefined && (typeof m.value !== 'string' || Buffer.byteLength(m.value) > VALUE_BYTES)) throw new ProtocolError('bad reply');
		if ((m.value === undefined) === (m.cancel === undefined)) throw new ProtocolError('a reply has a value or cancel');
		const question = waiting(m, session, 'prompt');
		if (!question) return;
		const p = question.prompt as PromptRequest;
		if (p.kind === 'secret' && meta?.nb !== true) throw new ProtocolError('a secret reply must be nb');
		if (m.cancel === true) return question.resolve(undefined);
		const value = m.value as string;
		if (p.kind === 'choice' && !p.choices?.includes(value)) throw new ProtocolError('a reply that is not one of the choices');
		question.resolve(p.kind === 'typed' && value !== p.expect ? undefined : value);
	};

	const edited: ChannelHandler = (m, session) => {
		only(m, ['t', 'id', 'q', 'text', 'cancel', 'more']);
		if (m.cancel !== undefined && m.cancel !== true) throw new ProtocolError('bad edited');
		if (m.more !== undefined && m.more !== true) throw new ProtocolError('bad edited');
		if (m.text !== undefined && typeof m.text !== 'string') throw new ProtocolError('bad edited');
		if ((m.text === undefined) === (m.cancel === undefined)) throw new ProtocolError('edited has a text or cancel');
		const question = waiting(m, session, 'edit');
		if (!question) return;
		if (m.cancel === true) return question.resolve(undefined);
		question.edited = (question.edited ?? '') + (m.text as string);
		if (Buffer.byteLength(question.edited) > EDIT_BYTES) return question.reject(new Error('The edited text is over 1 MiB'));
		if (m.more !== true) question.resolve(question.edited);
	};

	/** The app left a view: `error` when it could not show it. */
	const viewed: ChannelHandler = (m, session) => {
		only(m, ['t', 'id', 'q', 'error']);
		if (m.error !== undefined && (typeof m.error !== 'string' || m.error.length > ERROR_CHARS)) throw new ProtocolError('bad viewed');
		const question = waiting(m, session, 'view');
		if (!question) return;
		if (m.error !== undefined) question.reject(new Error(m.error as string));
		else question.resolve(undefined);
	};

	const handlers: Record<string, ChannelHandler> = {run: start, cancel, answer, reply, edited, viewed};
	return {
		handlers,
		/** A fresh session: runs still going are announced as lost (their output goes on from here); their open questions are asked again. */
		onFresh(session: LinkSession): void {
			for (const [id, run] of runs.get(session.device) ?? []) {
				session.send({t: 'run.lost', id});
				for (const question of run.questions.values()) {
					question.edited = undefined;
					for (const f of question.frames) session.send(f);
				}
			}
		},
		/** A connection joined: a secret reply on the way over the old one may be lost, so its prompt ends the run. */
		onAttach(session: LinkSession): void {
			for (const run of runs.get(session.device)?.values() ?? []) {
				for (const question of [...run.questions.values()]) if (question.prompt?.kind === 'secret') question.reject(failed(SECRET_LOST));
			}
		},
		/** The secret scanner stopped a message of a run (or a run line): the run ends at once, as blocked. True when it was one. */
		blocked(device: string, m: Message, pattern: string): boolean {
			if (typeof m.id !== 'string') return false;
			const done = {t: 'done', id: m.id, error: {message: blockedMessage(pattern), kind: 'blocked'}};
			const run = runs.get(device)?.get(m.id);
			if (run && !run.ended) {
				run.ended = true;
				run.controller.abort();
				send(device, done);
				return true;
			}
			// A run line that carried a secret never starts.
			if (m.t === 'run' && !run) {
				send(device, done);
				return true;
			}
			return run !== undefined;
		},
		/** The device was forgotten: its runs are cancelled. */
		forget(device: string): void {
			for (const r of runs.get(device)?.values() ?? []) r.controller.abort();
			runs.delete(device);
		},
		active: (device: string): string[] => [...(runs.get(device)?.keys() ?? [])],
	};
}
