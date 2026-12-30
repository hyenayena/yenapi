import {mkdir, stat} from 'node:fs/promises';
import path from 'node:path';
import {hostLog} from '../log/index.js';
import {RESERVED_NAMES} from './manifest.js';

/** Where modules, their data and the package manager's own files are. */
export const root = process.env.YENA_HOME ?? process.cwd();

export const modulesDir = path.join(root, 'modules');

export const dataDir = process.env.YENA_DATA ?? path.join(root, '.yenapi');

export const stateDir = hostStateDir(process.env, root);

export const overlayDir: string | undefined =
	process.env.YENA_DATA && process.env.YENA_DEV_CHILD !== '1' ? path.join(stateDir, 'modules') : undefined;

export function hostStateDir(env: NodeJS.ProcessEnv, codeRoot: string): string {
	return env.YENA_DATA ? path.join(env.YENA_DATA, 'host') : codeRoot;
}

/** The user's changes to modules (changes.ts). */
export const changesDir = path.join(dataDir, 'host', 'changes');

export async function moduleDataDir(name: string): Promise<string> {
	if (RESERVED_NAMES.has(name)) throw new Error(`Module name "${name}" is reserved by yena`);
	const dir = path.join(dataDir, name);
	await mkdir(dir, {recursive: true});
	return dir;
}

export const pmLog = () => hostLog().child('pm');

export const installDir = overlayDir ?? modulesDir;

export async function exists(p: string) {
	return stat(p).then(
		() => true,
		() => false,
	);
}

export const inside = (dir: string, p: string) => !path.relative(dir, p).startsWith('..');
