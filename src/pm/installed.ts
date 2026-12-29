import {readdir} from 'node:fs/promises';
import path from 'node:path';
import {noted} from '../log/index.js';
import {readManifest} from './manifest.js';
import {loadableModules} from './versions.js';
import {type Copy, type ModuleOrigin, pickCopy} from './overlay.js';
import {exists, modulesDir, overlayDir, pmLog} from './folders.js';
import {imageLock, imageLockPath, installLockPath, type Lock, readLock} from './locks.js';

/** What is installed. */
export type ResolvedModule = Copy & {origin: ModuleOrigin};

export type SkippedModule = {name: string; version: string; imageVersion: string};

export async function readCopies(dir: string, origin: ModuleOrigin): Promise<Map<string, Copy>> {
	const copies = new Map<string, Copy>();
	for (const name of await subdirs(dir)) {
		const moduleDir = path.join(dir, name);
		try {
			copies.set(name, {dir: moduleDir, manifest: await readManifest(moduleDir)});
		} catch (error) {
			pmLog().warn('module manifest unreadable', {dir: name, origin, err: error});
		}
	}
	return copies;
}

export async function resolveModules(): Promise<{modules: ResolvedModule[]; skipped: SkippedModule[]}> {
	const image = await readCopies(modulesDir, 'image');
	const overlay = overlayDir === undefined ? new Map<string, Copy>() : await readCopies(overlayDir, 'overlay');
	const modules: ResolvedModule[] = [];
	const skipped: SkippedModule[] = [];
	for (const name of [...new Set([...image.keys(), ...overlay.keys()])].sort()) {
		const picked = pickCopy(image.get(name), overlay.get(name));
		if (!picked) continue;
		modules.push({...picked.winner, origin: picked.origin});
		const lost = overlay.get(name);
		if (lost && picked.origin === 'image') {
			skipped.push({name, version: lost.manifest.version, imageVersion: picked.winner.manifest.version});
		}
	}
	return {modules, skipped};
}

export async function installedModules(): Promise<ResolvedModule[]> {
	return (await resolveModules()).modules;
}

export async function subdirs(dir: string): Promise<string[]> {
	const entries = await readdir(dir, {withFileTypes: true}).catch(noted('folder not read', []));
	return entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name);
}

export type ModuleStatus = {
	name: string;
	version?: string;
	description?: string;
	category?: string;
	source?: string;
	commit?: string;
	state: 'ok' | 'missing' | 'untracked' | 'broken' | 'incompatible';
	error?: string;
	origin: ModuleOrigin;
	active: boolean;
};

export const overlayEnabled = overlayDir !== undefined;

/** Modules the image names for a start but does not hold: `mod install` without a name brings them all. */
export async function offeredModules(): Promise<string[]> {
	const have = new Set((await installedModules()).map(m => m.manifest.name));
	return Object.keys((await imageLock()).modules).filter(name => !have.has(name)).sort();
}

export async function list(): Promise<ModuleStatus[]> {
	const winners = await installedModules();
	const inUse = new Set(winners.map(m => m.dir));
	const refused = new Map(loadableModules(winners).refused.map(r => [r.name, r.reasons]));
	const reasonsByDir = new Map(winners.flatMap(m => (refused.has(m.manifest.name) ? [[m.dir, refused.get(m.manifest.name)!] as const] : [])));
	const roots: {origin: ModuleOrigin; dir: string; lock: Lock}[] = [{origin: 'image', dir: modulesDir, lock: await readLock(imageLockPath)}];
	if (overlayDir !== undefined) roots.push({origin: 'overlay', dir: overlayDir, lock: await readLock(installLockPath)});
	const result: ModuleStatus[] = [];

	for (const {origin, dir: rootDir, lock} of roots) {
		const names = new Set([...Object.keys(lock.modules), ...(await subdirs(rootDir))]);
		for (const name of names) {
			const entry = lock.modules[name];
			const dir = path.join(rootDir, name);
			const base = {name, source: entry?.source, commit: entry?.commit, version: entry?.version, origin, active: inUse.has(dir)};

			if (!(await exists(dir))) {
				// Named for a start (offeredModules), not lost.
				if (origin === 'image' && overlayDir !== undefined) continue;
				result.push({...base, state: 'missing'});
				continue;
			}
			try {
				const m = await readManifest(dir);
				const reasons = reasonsByDir.get(dir);
					const shown = {...base, version: m.version, description: m.description, ...(m.category && {category: m.category})};
					result.push(reasons ? {...shown, state: 'incompatible', error: reasons.join('; ')} : {...shown, state: entry ? 'ok' : 'untracked'});
			} catch (error) {
				result.push({...base, state: 'broken', error: (error as Error).message});
			}
		}
	}
	return result.sort((a, b) => a.name.localeCompare(b.name) || (a.origin === b.origin ? 0 : a.origin === 'image' ? -1 : 1));
}
