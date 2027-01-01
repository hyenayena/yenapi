import {randomUUID} from 'node:crypto';
import {cp, mkdir, readFile, rename, rm} from 'node:fs/promises';
import path from 'node:path';
import {noted} from '../log/index.js';
import {type Manifest, readManifest} from './manifest.js';
import {type DependencyProblem, dependencyProblems, type ModuleVersion, problemKey, satisfies} from './versions.js';
import {gitSshFor} from './git-ssh.js';
import {compareVersions, type Copy, pickCopy} from './overlay.js';
import {activate, type Activated, activateOld, restartFor} from './activate.js';
import {type Log, run} from './run.js';
import {parseSource, type Source} from './source.js';
import {keepForRestart} from './pending.js';
import {exists, inside, installDir, modulesDir, overlayDir, pmLog, root} from './folders.js';
import {imageLock, installLockPath, type Lock, readLock, writeLock} from './locks.js';
import {readCopies, type ResolvedModule, resolveModules} from './installed.js';

/** The folder a module was installed from, when it is not there any more (a stage, a clone in /tmp). */
export async function goneFolder(source: string): Promise<string | undefined> {
	const src = parseSource(source, root);
	return src.kind === 'path' && !(await exists(src.path)) ? src.path : undefined;
}

/** An install in two steps: everything is fetched and checked beside the modules, then put in place at once. */
export async function fetchSource(src: Source, dest: string, log: Log, account?: string): Promise<string | undefined> {
	if (src.kind === 'path') {
		if (!(await exists(src.path))) throw new Error(`Folder ${src.path} does not exist`);
		if (inside(modulesDir, src.path) || inside(installDir, src.path)) {
			throw new Error('Cannot install a module from the modules/ folder itself');
		}
		const skip = new Set(['.git', 'node_modules', '.venv']);
		await cp(src.path, dest, {recursive: true, filter: p => !skip.has(path.basename(p))});
		return undefined;
	}

	await mkdir(dest, {recursive: true});
	const trace = pmLog();
	await run('git', ['init', '-q'], {cwd: dest, trace});
	const env = account === undefined ? undefined : {GIT_SSH_COMMAND: await gitSshFor(account)};
	await run('git', ['fetch', '-q', '--depth', '1', src.url, src.ref ?? 'HEAD'], {cwd: dest, log, trace, scrubEnv: true, ...(env && {env})});
	await run('git', ['-c', 'advice.detachedHead=false', 'checkout', '-q', 'FETCH_HEAD'], {cwd: dest, trace});
	const commit = (await run('git', ['rev-parse', 'HEAD'], {cwd: dest, trace})).trim();
	await rm(path.join(dest, '.git'), {recursive: true, force: true});
	return commit;
}

export type Staged = {
	name: string;
	spec: string;
	staging: string;
	manifest: Manifest;
	commit: string | undefined;
	account: string | undefined;
	carried?: boolean;
	npmInstall?: boolean;
};

export type Session = {
	lock: Lock;
	image: Lock;
	log: Log;
	seen: Set<string>;
	staged: Map<string, Staged>;
	stagings: string[];
	backups: string[];
	resolved: ResolvedModule[];
};

export const lockEntry = (s: Session, name: string) => s.lock.modules[name] ?? s.image.modules[name];

export type StageOptions = {
	pinCommit?: string;
	account?: string;
	current?: string;
	noDeps?: boolean;
};

export async function stageOne(spec: string, s: Session, {pinCommit, account, current, noDeps}: StageOptions = {}): Promise<Manifest> {
	const trace = pmLog();
	const src = parseSource(spec, root, {ssh: account !== undefined});
	if (pinCommit && src.kind === 'git') src.ref = pinCommit;

	await mkdir(installDir, {recursive: true});
	const staging = path.join(installDir, `.staging-${randomUUID()}`);
	s.stagings.push(staging);

	s.log(`↓ ${spec}${pinCommit ? ` @ ${pinCommit.slice(0, 7)}` : ''}`);
	trace.info('install started', {spec, kind: src.kind, pinned: pinCommit?.slice(0, 7), account: account !== undefined});
	const commit = await fetchSource(src, staging, s.log, account);
	const manifest = await readManifest(staging);
	trace.info('fetched', {module: manifest.name, version: manifest.version, commit: commit?.slice(0, 7)});
	s.seen.add(manifest.name);
	if (current !== undefined && commit === current) {
		s.log(`  (no changes)`);
		trace.info('unchanged', {module: manifest.name});
		await rm(staging, {recursive: true, force: true});
		return manifest;
	}
	if (s.staged.has(manifest.name)) {
		await rm(staging, {recursive: true, force: true});
		return manifest;
	}
	s.staged.set(manifest.name, {name: manifest.name, spec, staging, manifest, commit, account, npmInstall: !manifest.install && (await hasRuntimeDependencies(staging))});
	if (noDeps) return manifest;

	const have = new Map(s.resolved.map(m => [m.manifest.name, m.manifest]));
	for (const [dep, d] of Object.entries(manifest.dependencies)) {
		const installed = have.get(dep);
		if ((d.optional && !installed) || s.seen.has(dep) || s.staged.has(dep)) continue;
		if (installed && satisfies(installed.version, d.range)) continue;
		trace.info('staging dependency', {module: manifest.name, dependency: dep, present: installed !== undefined});
		const locked = lockEntry(s, dep);
		const entry = locked && (await goneFolder(locked.source)) ? undefined : locked;
		const staged = installed
			? await stageOne(entry?.source ?? d.source, s, {account: entry?.account ?? account})
			: await stageOne(d.source, s, {pinCommit: entry?.commit, account: entry?.account ?? account});
		if (staged.name !== dep) throw new Error(`Dependency "${dep}" is actually named "${staged.name}"`);
	}
	return manifest;
}

export function dependencyOrder(staged: Staged[]): Staged[] {
	const byName = new Map(staged.map(st => [st.name, st]));
	const done = new Set<string>();
	const ordered: Staged[] = [];
	const visit = (st: Staged) => {
		if (done.has(st.name)) return;
		done.add(st.name);
		for (const dep of Object.keys(st.manifest.dependencies)) {
			const d = byName.get(dep);
			if (d) visit(d);
		}
		ordered.push(st);
	};
	staged.forEach(visit);
	return ordered;
}

export const toVersions = (copies: Map<string, Copy>): ModuleVersion[] =>
	[...copies.values()].map(c => ({name: c.manifest.name, version: c.manifest.version, dependencies: c.manifest.dependencies}));

export function winnerCopies(image: Map<string, Copy>, overlay: Map<string, Copy>): Map<string, Copy> {
	const winners = new Map<string, Copy>();
	for (const name of new Set([...image.keys(), ...overlay.keys()])) {
		const picked = pickCopy(image.get(name), overlay.get(name));
		if (picked) winners.set(name, picked.winner);
	}
	return winners;
}

export async function plannedVersions(staged: readonly {name: string; dir: string; manifest: Manifest}[]): Promise<{current: ModuleVersion[]; planned: ModuleVersion[]}> {
	const image = await readCopies(modulesDir, 'image');
	const overlay = overlayDir === undefined ? new Map<string, Copy>() : await readCopies(overlayDir, 'overlay');
	const current = toVersions(winnerCopies(image, overlay));
	const target = overlayDir === undefined ? image : overlay;
	for (const st of staged) target.set(st.name, {dir: st.dir, manifest: st.manifest});
	return {current, planned: toVersions(winnerCopies(image, overlay))};
}

export class RefusedInstall extends Error {}

export function refusalParts(problems: readonly DependencyProblem[], versionOf: (name: string) => string | undefined): string[] {
	return problems.map(p => {
		const head = `${p.dependent} needs ${p.dependency} ${p.range}`;
		const v = versionOf(p.dependency);
		return v === undefined ? `${head}, which would not be installed` : `${head}, ${p.dependency} would be ${v}`;
	});
}

export function refusalText(problems: readonly DependencyProblem[], versionOf: (name: string) => string | undefined): string {
	const parts = refusalParts(problems, versionOf);
	const names = [...new Set(problems.flatMap(p => [p.dependency, p.dependent]))];
	return `Refused, nothing was changed: ${parts.join('; ')}. Run "mod fix" to find compatible versions, or update them together (mod update ${names.join(' ')})`;
}

export const NPM_INSTALL = ['npm', 'install', '--prefix', '.', '--omit=dev', '--no-audit', '--no-fund'];

export type StagedModules = Map<string, {manifest: Manifest; dir: string}>;

export type ApplyOptions = {after?: (staged: StagedModules) => Promise<void>; exec?: typeof run};

export async function applyStaged(s: Session, {after, exec = run}: ApplyOptions = {}) {
	const trace = pmLog();
	const staged = dependencyOrder([...s.staged.values()]);
	if (staged.length === 0) {
		await after?.(new Map());
		return;
	}

	for (const st of staged) {
		if (await exists(path.join(installDir, st.name, '.git'))) {
			throw new Error(`modules/${st.name} is a git checkout; update it with git or remove it first`);
		}
	}
	const {current, planned} = await plannedVersions(staged.map(st => ({name: st.name, dir: st.staging, manifest: st.manifest})));
	const before = new Set(dependencyProblems(current).map(problemKey));
	const fresh = dependencyProblems(planned).filter(p => !before.has(problemKey(p)));
	if (fresh.length > 0) {
		const versions = new Map(planned.map(m => [m.name, m.version]));
		trace.warn('install refused', {problems: fresh.length});
		throw new RefusedInstall(refusalText(fresh, name => versions.get(name)));
	}

	const names = staged.map(st => st.name);
	let active: Activated | 'tried' | undefined;
	const swapped: {name: string; target: string; backup: string; moved: boolean; placed: boolean}[] = [];
	try {
		for (const st of staged) {
			const target = path.join(installDir, st.name);
			const backup = path.join(installDir, `.backup-${randomUUID()}`);
			s.backups.push(backup);
			const rec = {name: st.name, target, backup, moved: false, placed: false};
			swapped.push(rec);
			if (await exists(target)) {
				await rename(target, backup);
				rec.moved = true;
			}
			await rename(st.staging, target);
			rec.placed = true;
			trace.info('swapped into place', {module: st.name, replaced: rec.moved});
			const script = st.manifest.install;
			if (!script) {
				if (st.npmInstall) {
					s.log(`  $ ${NPM_INSTALL.join(' ')}`);
					const npmStarted = Date.now();
					trace.info('npm install started', {module: st.name});
					try {
						await exec('npm', NPM_INSTALL.slice(1), {cwd: target, log: s.log, trace, scrubEnv: true});
					} finally {
						trace.info('npm install finished', {module: st.name, ms: Date.now() - npmStarted});
					}
				}
				continue;
			}
			s.log(`  $ ${script}`);
			const started = Date.now();
			trace.info('install script started', {module: st.name});
			try {
				await run(script, [], {cwd: target, shell: true, log: s.log, trace, scrubEnv: true});
			} finally {
				trace.info('install script finished', {module: st.name, ms: Date.now() - started});
			}
		}
		await after?.(new Map(staged.map(st => [st.name, {manifest: st.manifest, dir: path.join(installDir, st.name)}])));
		// Before the old copies are dropped: modules that do not load go back to them. An import (`after`) has put new data
		// in place, which the old code may not read: it stays, and the registry brings its modules in.
		if (!after) {
			active = 'tried';
			active = await activate(names, s.log);
		}
	} catch (error) {
		trace.warn('rolling back', {modules: swapped.length, err: error});
		const failed: string[] = [];
		for (const rec of swapped.reverse()) {
			try {
				if (rec.placed) await rm(rec.target, {recursive: true, force: true});
				if (rec.moved) await rename(rec.backup, rec.target);
			} catch (rollbackError) {
				trace.error('rollback failed', {module: rec.name, err: rollbackError});
				failed.push(rec.name);
			}
		}
		if (failed.length > 0) {
			throw new Error(`${(error as Error).message}\nRollback failed for ${failed.join(', ')}; remove them and reinstall`);
		}
		if (active === 'tried') await activateOld(names, s.log);
		throw error;
	}

	if (active === 'restart') {
		const kept = keepForRestart(
			swapped.map(rec => {
				const entry = s.lock.modules[rec.name];
				return {name: rec.name, version: s.staged.get(rec.name)!.manifest.version, ...(rec.moved && {backup: rec.backup}), ...(entry && {entry})};
			}),
		);
		s.backups = s.backups.filter(b => !kept.has(b));
	}
	for (const st of staged) {
		if (st.carried) delete s.lock.modules[st.name];
		else s.lock.modules[st.name] = {source: st.spec, version: st.manifest.version, commit: st.commit, ...(st.account !== undefined && {account: st.account})};
	}
	await writeLock(s.lock);
	trace.info('lock written', {modules: staged.length});
	for (const st of staged) {
		trace.info('install finished', {module: st.name, version: st.manifest.version});
		s.log(`✓ ${st.name}@${st.manifest.version}`);
		await warnIfShadowed(st.manifest, s.log);
	}
	if (active === 'restart') {
		s.log('If the service does not run with the new versions, it goes back to the ones before by itself; mod list shows which run.');
		await restartFor(names, s.log);
	}
}

export async function warnIfShadowed(manifest: Manifest, log: Log) {
	if (overlayDir === undefined) return;
	const image = await readManifest(path.join(modulesDir, manifest.name)).catch(noted('image manifest not read', undefined));
	if (image && compareVersions(manifest.version, image.version) < 0) {
		log(`! The image has ${manifest.name} ${image.version}, newer than ${manifest.version}; the image copy stays in use`);
	}
}

export async function withSession<T>(log: Log, work: (s: Session) => Promise<T>): Promise<T> {
	const s: Session = {
		lock: await readLock(installLockPath),
		image: await imageLock(),
		log,
		seen: new Set(),
		staged: new Map(),
		stagings: [],
		backups: [],
		resolved: (await resolveModules()).modules,
	};
	try {
		return await work(s);
	} catch (error) {
		pmLog().error('install failed', {err: error});
		throw error;
	} finally {
		for (const dir of [...s.stagings, ...s.backups]) await rm(dir, {recursive: true, force: true});
	}
}

export async function hasRuntimeDependencies(dir: string): Promise<boolean> {
	try {
		const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')) as {dependencies?: unknown};
		const deps = pkg.dependencies;
		return typeof deps === 'object' && deps !== null && Object.keys(deps).length > 0;
	} catch {
		return false;
	}
}
