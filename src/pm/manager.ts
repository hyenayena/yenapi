import {randomUUID} from 'node:crypto';
import {chmod, mkdir, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {ModuleDataFile} from '../api.js';
import {noted} from '../log/index.js';
import {type Manifest, readManifest} from './manifest.js';
import {pathProblem} from './module-data.js';
import {dependencyProblems, hostRangeProblem, satisfies} from './versions.js';
import {compareVersions} from './overlay.js';
import {activate, restartFor} from './activate.js';
import {isRequiredModule} from './required.js';
import {type Log, run} from './run.js';
import {officialModuleName} from './source.js';
import {exists, installDir, modulesDir, overlayDir, pmLog} from './folders.js';
import {installLockPath, readLock, writeLock} from './locks.js';
import {installedModules, type ResolvedModule} from './installed.js';
import {applyStaged, hasRuntimeDependencies, lockEntry, plannedVersions, refusalParts, RefusedInstall, goneFolder, type Session, type StagedModules, stageOne, withSession} from './stage-install.js';

export type InstallOptions = {account?: string};

export async function install(specs: string[], log: Log, {account}: InstallOptions = {}) {
	const trace = pmLog();
	trace.info('install command started', {specs: specs.length});
	await withSession(log, async s => {
		if (specs.length > 0) {
			for (const spec of new Set(specs)) {
				const name = officialModuleName(spec);
				if (name && s.seen.has(name)) continue;
				await stageOne(spec, s, {account});
			}
			await applyStaged(s);
			trace.info('install command finished', {specs: specs.length});
			return;
		}

		// The ones yena offers for a start (the image's lock) and those that were installed here before.
		const offered = Object.entries(s.image.modules).filter(([name]) => !s.lock.modules[name] && !s.resolved.some(m => m.manifest.name === name));
		for (const [name, entry] of [...offered, ...Object.entries(s.lock.modules)]) {
			if (s.seen.has(name) || (await exists(path.join(installDir, name)))) continue;
			const folder = await goneFolder(entry.source);
			if (folder !== undefined) {
				log(`! ${stays(name, folder)}`);
				continue;
			}
			await stageOne(entry.source, s, {pinCommit: entry.commit, account: entry.account});
		}
		const have = new Set(s.resolved.map(m => m.manifest.name));
		for (const {manifest} of s.resolved) {
			for (const [dep, d] of Object.entries(manifest.dependencies)) {
				if (d.optional || have.has(dep) || s.seen.has(dep)) continue;
				const entry = lockEntry(s, dep);
				await stageOne(d.source, s, {pinCommit: entry?.commit, account: entry?.account});
			}
		}
		const restored = s.staged.size;
		await applyStaged(s);
		trace.info('install command finished', {specs: 0, restored});
		log(restored ? `Modules installed: ${restored}` : 'All modules are already installed');
	});
}

export type PinnedItem = {spec: string; commit?: string; account?: string};

export async function installPinned(items: readonly PinnedItem[], log: Log) {
	pmLog().info('install pinned started', {specs: items.length});
	await withSession(log, async s => {
		for (const {spec, commit, account} of items) {
			await stageOne(spec, s, {...(commit !== undefined && {pinCommit: commit}), ...(account !== undefined && {account})});
		}
		await applyStaged(s);
	});
}

export type AlignItem =
	| {name: string; version: string; spec: string; commit: string; account?: string}
	| {name: string; version: string; files: readonly ModuleDataFile[]};

export type AlignOptions = {hostVersion?: string; exec?: typeof run};

async function stageFiles(item: {name: string; version: string; files: readonly ModuleDataFile[]}, s: Session, problems: string[]) {
	for (const file of item.files) {
		const problem = pathProblem(file.path);
		if (problem) {
			problems.push(`${item.name}: a file path in the export ${problem}`);
			return;
		}
	}
	await mkdir(installDir, {recursive: true});
	const staging = path.join(installDir, `.staging-${randomUUID()}`);
	s.stagings.push(staging);
	await mkdir(staging, {mode: 0o755});
	for (const file of item.files) {
		const abs = path.join(staging, ...file.path.split('/'));
		await mkdir(path.dirname(abs), {recursive: true, mode: 0o755});
		await writeFile(abs, file.data, {flag: 'wx', mode: file.mode & 0o777});
		await chmod(abs, file.mode & 0o777);
	}
	let manifest: Manifest;
	try {
		manifest = await readManifest(staging);
	} catch (error) {
		problems.push(`${item.name}: ${(error as Error).message}`);
		return;
	}
	if (manifest.name !== item.name || manifest.version !== item.version) {
		problems.push(`${item.name}: the packed yena.json says ${manifest.name}@${manifest.version}`);
		return;
	}
	s.seen.add(manifest.name);
	s.staged.set(manifest.name, {
		name: manifest.name,
		spec: '',
		staging,
		manifest,
		commit: undefined,
		account: undefined,
		carried: true,
		npmInstall: !manifest.install && (await hasRuntimeDependencies(staging)),
	});
	pmLog().info('files staged', {module: manifest.name, files: item.files.length});
}

export async function alignPinned(
	items: readonly AlignItem[],
	log: Log,
	after: (staged: StagedModules) => Promise<void>,
	{hostVersion, exec}: AlignOptions = {},
) {
	pmLog().info('align started', {modules: items.length});
	await withSession(log, async s => {
		const problems: string[] = [];
		for (const item of items) {
			if ('files' in item) {
				await stageFiles(item, s, problems);
				continue;
			}
			const manifest = await stageOne(item.spec, s, {pinCommit: item.commit, noDeps: true, ...(item.account !== undefined && {account: item.account})});
			if (manifest.name !== item.name) {
				problems.push(`${item.name}: ${item.spec} at ${item.commit.slice(0, 7)} is named "${manifest.name}"`);
			} else if (manifest.version !== item.version) {
				problems.push(`${item.name}: commit ${item.commit.slice(0, 7)} has version ${manifest.version}, the export says ${item.version}`);
			}
		}

		const stagedAll = [...s.staged.values()];
		for (const st of stagedAll) {
			if (hostVersion !== undefined && st.manifest.host !== undefined && !satisfies(hostVersion, st.manifest.host)) {
				problems.push(hostRangeProblem(st.name, st.manifest.version, st.manifest.host, hostVersion));
			}
			if (overlayDir !== undefined) {
				const image = await readManifest(path.join(modulesDir, st.name)).catch(noted('image manifest not read', undefined));
				if (image && compareVersions(st.manifest.version, image.version) < 0) {
					problems.push(`${st.name} ${st.manifest.version} cannot replace the image's ${image.version}: a newer image copy always wins`);
				}
			}
		}
		if (stagedAll.length > 0) {
			const {planned} = await plannedVersions(stagedAll.map(st => ({name: st.name, dir: st.staging, manifest: st.manifest})));
			const names = new Set(s.staged.keys());
			const versions = new Map(planned.map(m => [m.name, m.version]));
			const involved = dependencyProblems(planned).filter(p => names.has(p.dependent) || names.has(p.dependency));
			problems.push(...refusalParts(involved, name => versions.get(name)));
		}
		if (problems.length > 0) {
			pmLog().warn('align refused', {problems: problems.length});
			throw new RefusedInstall(`Refused, nothing was changed:\n${problems.map(p => `- ${p}`).join('\n')}`);
		}

		await applyStaged(s, {after, ...(exec && {exec})});
		pmLog().info('align finished', {modules: items.length});
	});
}

// A loaded module without a lock entry (baked from a working copy) is fetched from where its dependents say it lives.
const declaredSource = (resolved: readonly ResolvedModule[], name: string): string =>
	resolved.map(m => m.manifest.dependencies[name]?.source).find(source => source !== undefined) ?? name;

const stays = (name: string, folder: string): string => {
	const text = `${name} was installed from ${folder}, which is gone`;
	return `${text}; give it a new source: mod install <source>${officialModuleName(name) ? ` (mod install ${name} takes the official one, if there is one)` : ''}`;
};

export async function update(names: string[], log: Log) {
	await withSession(log, async s => {
		const known = {...s.image.modules, ...s.lock.modules};
		const inUse = new Map(s.resolved.map(m => [m.manifest.name, m.origin]));
		const targets = names.length > 0 ? names : Object.keys(known).filter(name => inUse.has(name) || s.lock.modules[name]).sort();
		pmLog().info('update started', {specs: targets.length});
		if (targets.length === 0) return log('No modules installed');

		const gone: string[] = [];
		for (const name of targets) {
			const entry = known[name] ?? (inUse.has(name) ? {source: declaredSource(s.resolved, name)} : undefined);
			if (!entry) throw new Error(`Module "${name}" is not installed`);
			if (s.seen.has(name)) continue;
			const origin = inUse.get(name);
			const current = origin === undefined ? undefined : (origin === 'overlay' || overlayDir === undefined ? s.lock : s.image).modules[name]?.commit;
			const folder = await goneFolder(entry.source);
			if (folder !== undefined) {
				gone.push(stays(name, folder));
				log(`! Skipped: ${gone.at(-1)}`);
				continue;
			}
			await stageOne(entry.source, s, {account: entry.account, ...(current !== undefined && {current})});
		}
		if (names.length > 0 && gone.length === targets.length) throw new Error(gone.join('\n'));
		await applyStaged(s);
		pmLog().info('update finished', {specs: targets.length});
	});
}

export async function remove(names: string[], log: Log) {
	if (names.length === 0) throw new Error('Specify which modules to remove');
	const lock = await readLock(installLockPath);
	pmLog().info('remove started', {specs: names.length, names});
	for (const name of names) {
		if (!isRequiredModule(name) || (overlayDir !== undefined && (await exists(path.join(modulesDir, name))))) continue;
		throw new Error(`${name} is required and cannot be removed; update it with: mod update ${name}`);
	}

	for (const name of names) {
		const dir = path.join(installDir, name);
		if (!lock.modules[name] && !(await exists(dir))) {
			if (overlayDir !== undefined && (await exists(path.join(modulesDir, name)))) {
				throw new Error(`${name} is part of the image and cannot be removed`);
			}
			throw new Error(`Module "${name}" is not installed`);
		}
		const imageCopy = overlayDir !== undefined && (await exists(path.join(modulesDir, name)));

		if (!imageCopy) {
			const dependents = (await installedModules()).filter(
				m => m.manifest.name !== name && !names.includes(m.manifest.name) && name in m.manifest.dependencies,
			);
			if (dependents.length > 0) {
				log(`! Modules depending on "${name}": ${dependents.map(m => m.manifest.name).join(', ')}`);
			}
		}

		await rm(dir, {recursive: true, force: true});
		delete lock.modules[name];
		await writeLock(lock);
		log(`✗ ${name}${imageCopy ? ' (the image copy is used again)' : ''}`);
	}
	pmLog().info('remove finished', {specs: names.length});
	if ((await activate(names, log)) === 'restart') await restartFor(names, log);
}

