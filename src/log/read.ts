import {readFile} from 'node:fs/promises';
import path from 'node:path';
import type {LogLevel} from '../api.js';
import {LEVELS} from './config.js';

export type LogRecord = {
	ts: string;
	level: LogLevel;
	scope: string;
	msg: string;
	pid?: number;
	trace?: string;
	kept?: boolean;
	data?: Record<string, unknown>;
};

export type LogFilter = {level?: LogLevel; module?: string; trace?: string; since?: number; find?: string};

export type Problem = {level: LogLevel; scope: string; msg: string; reason?: string; count: number; last: string; trace?: string};

const GENERATIONS = 3;

const parse = (line: string): LogRecord | undefined => {
	try {
		const r = JSON.parse(line) as Partial<LogRecord> | null;
		if (typeof r?.ts !== 'string' || typeof r.scope !== 'string' || typeof r.msg !== 'string') return undefined;
		return (LEVELS as readonly unknown[]).includes(r.level) ? (r as LogRecord) : undefined;
	} catch {
		// quiet: a line cut off by a crash; the ones around it still count
		return undefined;
	}
};

const matches = (r: LogRecord, f: LogFilter): boolean =>
	(f.level === undefined || LEVELS.indexOf(r.level) <= LEVELS.indexOf(f.level)) &&
	(f.module === undefined || r.scope === f.module || r.scope.startsWith(`${f.module}.`)) &&
	(f.trace === undefined || r.trace === f.trace) &&
	(f.since === undefined || Date.parse(r.ts) >= f.since) &&
	(f.find === undefined || JSON.stringify(r).toLowerCase().includes(f.find.toLowerCase()));

/** The records that match, in the order they happened, from the log file and the rotated ones before it. */
export async function readLog(file: string, filter: LogFilter = {}): Promise<LogRecord[]> {
	const {name, ext} = path.parse(file);
	const files = [...Array.from({length: GENERATIONS}, (_, i) => path.join(path.dirname(file), `${name}.${GENERATIONS - i}${ext}`)), file];
	const out: LogRecord[] = [];
	for (const f of files) {
		let text: string;
		try {
			text = await readFile(f, 'utf8');
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
			throw err;
		}
		for (const line of text.split('\n')) {
			const r = line === '' ? undefined : parse(line);
			if (r && matches(r, filter)) out.push(r);
		}
	}
	// Kept records are written after what happened later, and several processes write one file.
	return out.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The error a record carries: its name and message, and the first place of the stack that is not Node's own. */
export function errorOf(r: LogRecord): {text: string; at?: string} | undefined {
	const err = Object.values(r.data ?? {}).find(v => isObject(v) && typeof v['message'] === 'string' && typeof v['name'] === 'string') as Record<string, unknown> | undefined;
	if (!err) return undefined;
	const at = String(err['stack'] ?? '')
		.split('\n')
		.map(l => l.trim())
		.find(l => l.startsWith('at ') && !l.includes('node:') && !l.includes('node_modules'));
	return {text: `${err['name']}: ${err['message']}`, ...(at && {at: at.slice(3)})};
}

/** Warnings and errors, the same ones counted together, the latest first. */
export function problemsOf(records: readonly LogRecord[]): Problem[] {
	const groups = new Map<string, Problem>();
	for (const r of records) {
		if (r.level !== 'warn' && r.level !== 'error') continue;
		const reason = errorOf(r)?.text ?? (typeof r.data?.['reason'] === 'string' ? r.data['reason'] : undefined);
		const key = JSON.stringify([r.level, r.scope, r.msg, reason]);
		const count = (groups.get(key)?.count ?? 0) + 1;
		groups.set(key, {level: r.level, scope: r.scope, msg: r.msg, ...(reason !== undefined && {reason}), count, last: r.ts, ...(r.trace !== undefined && {trace: r.trace})});
	}
	return [...groups.values()].sort((a, b) => (a.last < b.last ? 1 : -1));
}

const VALUE_CAP = 200;
const short = (v: unknown): string => {
	const text = typeof v === 'string' ? v : JSON.stringify(v);
	return text.length > VALUE_CAP ? `${text.slice(0, VALUE_CAP)}…` : text;
};

export const localTime = (ts: string): string => {
	const d = new Date(ts);
	const two = (n: number) => String(n).padStart(2, '0');
	return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};

/** One record on one line, the error with its place on the next. */
export function recordText(r: LogRecord): string {
	const err = errorOf(r);
	const fields = Object.entries(r.data ?? {})
		.filter(([, v]) => !(err && isObject(v) && typeof v['stack'] === 'string'))
		.map(([k, v]) => `${k}=${short(v)}`);
	const head = [localTime(r.ts), r.level, r.scope, ...(r.trace ? [`#${r.trace}`] : []), r.msg, ...fields].join(' ');
	return err ? `${head}\n    ${short(err.text)}${err.at ? ` (${err.at})` : ''}` : head;
}
