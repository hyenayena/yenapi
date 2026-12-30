import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {overlayDir, root, stateDir} from './folders.js';

/** The lock files: which version of a module is installed, and from where. */
export const LOCK_FILE = 'yenapi-modules.json';

export const imageLockPath = path.join(root, LOCK_FILE);

export const installLockPath = overlayDir === undefined ? imageLockPath : path.join(stateDir, LOCK_FILE);

export type LockEntry = {
	source: string;
	version: string;
	commit?: string;
	account?: string;
};

export type Lock = {modules: Record<string, LockEntry>};

export async function readLock(file: string): Promise<Lock> {
	try {
		const data = JSON.parse(await readFile(file, 'utf8')) as Partial<Lock>;
		return {modules: data.modules ?? {}};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {modules: {}};
		throw new Error(`Failed to read ${path.basename(file)}: ${(error as Error).message}`);
	}
}

export async function writeLock(lock: Lock) {
	const sorted = Object.fromEntries(Object.entries(lock.modules).sort(([a], [b]) => a.localeCompare(b)));
	await mkdir(path.dirname(installLockPath), {recursive: true});
	await writeFile(installLockPath, JSON.stringify({modules: sorted}, null, '\t') + '\n');
}

export const imageLock = async (): Promise<Lock> => (overlayDir === undefined ? {modules: {}} : readLock(imageLockPath));
