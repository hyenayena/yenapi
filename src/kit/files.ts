import {randomBytes} from 'node:crypto';
import {mkdirSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {mkdir, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';

export type WriteOptions = {
	/** Of the file; 0600 when left out. */
	mode?: number;
	/** Of folders that have to be made; 0700 when left out. */
	dirMode?: number;
};

// Beside the file (a rename stays on one disk) and hidden, so a listing of the folder does not take it for an entry.
const temporary = (file: string): string => path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);

/**
 * Writes a file so that a reader sees the old text or the new one, never a part: beside it first, then over it. Makes
 * the folder when it is missing. Two writers at once do not break each other; the last one wins.
 */
export async function writeFileAtomic(file: string, data: string | Uint8Array, opts: WriteOptions = {}): Promise<void> {
	await mkdir(path.dirname(file), {recursive: true, mode: opts.dirMode ?? 0o700});
	const tmp = temporary(file);
	try {
		await writeFile(tmp, data, {flag: 'wx', mode: opts.mode ?? 0o600});
		await rename(tmp, file);
	} catch (err) {
		await rm(tmp, {force: true});
		throw err;
	}
}

export function writeFileAtomicSync(file: string, data: string | Uint8Array, opts: WriteOptions = {}): void {
	mkdirSync(path.dirname(file), {recursive: true, mode: opts.dirMode ?? 0o700});
	const tmp = temporary(file);
	try {
		writeFileSync(tmp, data, {flag: 'wx', mode: opts.mode ?? 0o600});
		renameSync(tmp, file);
	} catch (err) {
		rmSync(tmp, {force: true});
		throw err;
	}
}
