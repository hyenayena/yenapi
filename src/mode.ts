import {readFile, stat} from 'node:fs/promises';
import path from 'node:path';
import {writeFileAtomic} from './kit/files.js';
import {noted} from './log/index.js';

export type RootMode = 'image' | 'dev';

export type ModeState = {mode: RootMode; devRoot: string};

export const DEFAULT_DEV_ROOT = '/workplace/yenapi';
const FILE = 'mode.json';

export async function readMode(stateDir: string): Promise<ModeState> {
	let data: unknown;
	try {
		data = JSON.parse(await readFile(path.join(stateDir, FILE), 'utf8'));
	} catch {
		return {mode: 'image', devRoot: DEFAULT_DEV_ROOT};
	}
	const raw = (data ?? {}) as Partial<Record<keyof ModeState, unknown>>;
	const devRoot = typeof raw.devRoot === 'string' && path.isAbsolute(raw.devRoot) ? raw.devRoot : DEFAULT_DEV_ROOT;
	return {mode: raw.mode === 'dev' ? 'dev' : 'image', devRoot};
}

export async function writeMode(stateDir: string, state: ModeState): Promise<void> {
	await writeFileAtomic(path.join(stateDir, FILE), JSON.stringify(state, null, '\t') + '\n', {mode: 0o644, dirMode: 0o755});
}

const REQUIRED: {rel: string; dir: boolean}[] = [
	{rel: 'src/cli.ts', dir: false},
	{rel: 'node_modules', dir: true},
	{rel: 'modules/core', dir: true},
];

export async function checkDevRoot(dir: string): Promise<void> {
	if (!path.isAbsolute(dir)) throw new Error(`The dev root must be an absolute path: ${dir}`);
	const missing: string[] = [];
	for (const {rel, dir: isDir} of REQUIRED) {
		const st = await stat(path.join(dir, rel)).catch(noted('dev root not checked', undefined));
		if (!st || st.isDirectory() !== isDir) missing.push(rel);
	}
	if (missing.length > 0) throw new Error(`${dir} cannot run yena: missing ${missing.join(', ')}`);
}

export function runningMode(codeRoot: string, state: ModeState): RootMode {
	return path.resolve(codeRoot) === path.resolve(state.devRoot) ? 'dev' : 'image';
}
