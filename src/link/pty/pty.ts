import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {constants} from 'node:os';
import {fileURLToPath} from 'node:url';
import type {Writable} from 'node:stream';

// tsc copies no .py into dist/: the service (dist/link/pty/pty.js) uses the one in src/ next to it in the image.
const HELPER = [new URL('./pty-run.py', import.meta.url), new URL('../../../src/link/pty/pty-run.py', import.meta.url)].map(u => fileURLToPath(u)).find(p => existsSync(p)) ?? 'pty-run.py';
const signalName = (n: number): string => Object.entries(constants.signals).find(([, v]) => v === n)?.[0] ?? `SIG${n}`;

export type PtySpec = {command: string; args?: readonly string[]; cwd?: string; env?: NodeJS.ProcessEnv; cols: number; rows: number};
export type PtyExit = {code?: number; signal?: string};

export type Pty = {
	write(data: Uint8Array): void;
	resize(cols: number, rows: number): void;
	kill(): void;
	onData(fn: (data: Buffer) => void): void;
	exited: Promise<PtyExit>;
};

const size = (n: number): number => Math.max(1, Math.min(1000, Math.floor(n)));

/** One program in a pseudo-terminal, through the Python helper (Node has no PTY of its own). */
export function spawnPty(spec: PtySpec): Pty {
	const child = spawn('python3', [HELPER, String(size(spec.cols)), String(size(spec.rows)), spec.command, ...(spec.args ?? [])], {
		cwd: spec.cwd,
		env: {...(spec.env ?? process.env), TERM: spec.env?.TERM ?? 'xterm-256color'},
		stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
	});
	const control = child.stdio[3] as Writable;
	let listener: ((d: Buffer) => void) | undefined;
	child.stdout?.on('data', (d: Buffer) => listener?.(d));
	child.stdin?.on('error', () => {}); // quiet: the program ended; its exit is reported
	control.on('error', () => {}); // quiet: as above
	const exited = new Promise<PtyExit>(resolve => {
		child.once('error', () => resolve({code: 127}));
		child.once('close', (code, signal) => {
			if (code !== null && code > 128 && code < 160) resolve({signal: signalName(code - 128)});
			else resolve({...(code !== null && {code}), ...(signal !== null && {signal})});
		});
	});
	return {
		write: data => void child.stdin?.write(data),
		resize: (cols, rows) => void control.write(`${size(cols)} ${size(rows)}\n`),
		kill: () => void child.kill('SIGHUP'),
		onData: fn => void (listener = fn),
		exited,
	};
}
