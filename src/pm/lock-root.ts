import path from 'node:path';
import {noted} from '../log/index.js';
import {type Manifest, readManifest} from './manifest.js';
import {dependencyProblems, problemText} from './versions.js';
import {type Log, run} from './run.js';
import {exists, modulesDir, overlayDir, pmLog} from './folders.js';
import {imageLock, imageLockPath, installLockPath, type LockEntry, readLock, writeLock} from './locks.js';
import {subdirs} from './installed.js';

/** `mod lock`: writes the versions an image gets. */
export type LockInfo = {source: string; version: string; commit?: string; account?: string};

export async function locksByOrigin(): Promise<{image: Record<string, LockInfo>; overlay?: Record<string, LockInfo>}> {
	const image = (await readLock(imageLockPath)).modules;
	return overlayDir === undefined ? {image} : {image, overlay: (await readLock(installLockPath)).modules};
}

export async function imageVersionOf(name: string): Promise<string | undefined> {
	if (overlayDir === undefined) return undefined;
	return (await readManifest(path.join(modulesDir, name)).catch(noted('image manifest not read', undefined)))?.version;
}

export async function lockEntries(): Promise<Record<string, LockInfo>> {
	return {...(await imageLock()).modules, ...(await readLock(installLockPath)).modules};
}

export const OFFICIAL_ORIGIN = /^(?:https:\/\/github\.com\/|git@github\.com:)hyenayena\/([a-z0-9][a-z0-9._-]*?)(?:\.git)?$/;

export type LockChange = {add?: string[]; drop?: string[]};

/**
 * The base set of a working copy: the modules the image gets on a fresh install (the rest each install adds itself,
 * in the overlay). Only the modules already in the lock are recorded again, with what they need; `add` puts more in
 * and `drop` takes some out. With no lock yet every checkout is recorded.
 */
export async function lockRoot(log: Log, change: LockChange = {}) {
	if (overlayDir !== undefined) {
		throw new Error('mod lock records the modules of a working copy; run it in dev mode (mode dev)');
	}
	const old = (await readLock(installLockPath)).modules;
	const present = await subdirs(modulesDir);
	const manifests = new Map<string, Manifest>();
	for (const name of present) manifests.set(name, await readManifest(path.join(modulesDir, name)));
	const add = change.add ?? [];
	const drop = new Set(change.drop ?? []);
	for (const name of [...add, ...drop]) {
		if (!manifests.has(name)) throw new Error(`mod lock: there is no modules/${name.slice(0, 64)} here`);
	}
	const first = Object.keys(old).length === 0;
	const wanted = new Set(first ? present : [...Object.keys(old).filter(n => manifests.has(n)), ...add]);
	for (const name of drop) wanted.delete(name);
	// What the base set needs comes with it; a dropped module that is still needed is refused.
	const queue = [...wanted];
	while (queue.length > 0) {
		const m = manifests.get(queue.pop()!)!;
		for (const dep of Object.keys(m.dependencies ?? {})) {
			if (drop.has(dep)) throw new Error(`mod lock: ${m.name} needs ${dep}, so it stays in the base set`);
			if (manifests.has(dep) && !wanted.has(dep)) {
				wanted.add(dep);
				queue.push(dep);
			}
		}
	}
	const names = present.filter(n => wanted.has(n));
	const problems = dependencyProblems([...manifests.values()].map(m => ({name: m.name, version: m.version, dependencies: m.dependencies})));
	if (problems.length > 0) {
		throw new Error(`mod lock refuses an incompatible set: ${problems.map(problemText).join('; ')}`);
	}

	const modules: Record<string, LockEntry> = {};
	for (const name of names) {
		const dir = path.join(modulesDir, name);
		const manifest = manifests.get(name)!;
		const prev = old[name];
		if (!(await exists(path.join(dir, '.git')))) {
			if (prev) modules[name] = {...prev, version: manifest.version};
			else log(`! ${name} is not a git checkout and not in the lock; not locked`);
			continue;
		}
		const git = (...args: string[]) => run('git', ['-c', 'core.fsmonitor=false', '-C', dir, ...args], {env: {GIT_OPTIONAL_LOCKS: '0'}});
		let commit: string;
		let dirty: boolean;
		let origin: string | undefined;
		try {
			commit = (await git('rev-parse', 'HEAD')).trim();
			dirty = (await git('status', '--porcelain')).trim() !== '';
			origin = (await git('remote', 'get-url', 'origin').catch(noted('git origin not read', ''))).trim() || undefined;
		} catch (error) {
			throw new Error(`mod lock: cannot read the commit of modules/${name}: ${(error as Error).message}`);
		}
		if (dirty) {
			log(`! ${name} has uncommitted changes; not locked`);
			if (prev) modules[name] = prev;
			continue;
		}
		const official = origin === undefined ? undefined : OFFICIAL_ORIGIN.exec(origin)?.[1] === name;
		const source = prev?.source ?? (official ? name : origin);
		if (source === undefined) {
			log(`! ${name} has no remote; not locked`);
			continue;
		}
		modules[name] = {source, version: manifest.version, commit, ...(prev?.account !== undefined && {account: prev.account})};
		log(`✓ ${name}@${manifest.version} ${commit.slice(0, 7)}`);
	}
	const outside = present.filter(n => !wanted.has(n));
	if (outside.length > 0) log(`· not in the base set: ${outside.join(', ')} (mod lock <name> adds one)`);
	await writeLock({modules});
	pmLog().info('root lock written', {modules: Object.keys(modules).length});
}
