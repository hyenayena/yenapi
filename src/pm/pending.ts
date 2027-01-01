import {existsSync, readFileSync, rmSync} from 'node:fs';
import {rename, rm} from 'node:fs/promises';
import path from 'node:path';
import {writeFileAtomicSync} from '../kit/files.js';
import {installDir, pmLog, stateDir} from './folders.js';
import {installLockPath, type LockEntry, readLock, writeLock} from './locks.js';

/**
 * Modules that came in with a restart of the service, with the copies they replaced. The copies stay until the service
 * has run with the new ones for a while: a service that ends before that puts them back at its next start.
 */
export type PendingModule = {name: string; version: string; backup?: string; entry?: LockEntry};
/** `tried`: the service has started with them and has not been confirmed yet. */
type Pending = {dir: string; tried: boolean; modules: PendingModule[]};

const file = path.join(stateDir, 'pending-modules.json');

function readPending(): Pending | undefined {
	let text: string;
	try {
		text = readFileSync(file, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
	const p = JSON.parse(text) as Pending;
	// Written by yena in its other mode (image or dev): these are modules of that one.
	return p.dir === installDir ? p : undefined;
}

const writePending = (p: Pending) => writeFileAtomicSync(file, `${JSON.stringify(p, null, '\t')}\n`);

/** Called before the restart. Returns the backups that are kept now. */
export function keepForRestart(modules: readonly PendingModule[]): Set<string> {
	// Of a module that waits already, the copy that last ran is the older one.
	const before = readPending()?.modules ?? [];
	const all = [...before, ...modules.filter(m => !before.some(b => b.name === m.name))].map(m => ({...m, version: modules.find(n => n.name === m.name)?.version ?? m.version}));
	writePending({dir: installDir, tried: false, modules: all});
	return new Set(all.flatMap(m => (m.backup === undefined ? [] : [m.backup])));
}

/** At the start of the service. `watch`: new modules run for the first time; `back`: they ended the service before, and those before them are in place again. */
export async function startPending(): Promise<{watch: boolean; back: PendingModule[]}> {
	const p = readPending();
	if (!p) return {watch: false, back: []};
	if (!p.tried) {
		writePending({...p, tried: true});
		return {watch: true, back: []};
	}
	const lock = await readLock(installLockPath);
	for (const m of p.modules) {
		const target = path.join(installDir, m.name);
		if (m.backup === undefined) await rm(target, {recursive: true, force: true});
		else if (existsSync(m.backup)) {
			await rm(target, {recursive: true, force: true});
			await rename(m.backup, target);
		}
		if (m.entry) lock.modules[m.name] = m.entry;
		else delete lock.modules[m.name];
	}
	await writeLock(lock);
	rmSync(file, {force: true});
	pmLog().error('the service did not run with the new modules; the ones before are back', {names: p.modules.map(m => m.name)});
	return {watch: false, back: p.modules};
}

/** The service ends because it was asked to, so that says nothing about the new modules: the next start tries them again. */
export function pauseTrial(): void {
	const p = readPending();
	if (p?.tried) writePending({...p, tried: false});
}

export async function confirmPending(): Promise<void> {
	const p = readPending();
	if (!p) return;
	rmSync(file, {force: true});
	for (const m of p.modules) if (m.backup !== undefined) await rm(m.backup, {recursive: true, force: true});
	pmLog().info('the new modules run', {names: p.modules.map(m => m.name)});
}
