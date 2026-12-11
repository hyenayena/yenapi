import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {EventBus, Logger, StartupAlert} from './api.js';
import {gitSshFor} from './pm/git-ssh.js';
import {parseManifest} from './pm/manifest.js';
import {installedModules, locksByOrigin, root, type LockInfo} from './pm/manager.js';
import {scrubbedEnv} from './pm/run.js';
import {parseSource} from './pm/source.js';
import {parsePlainVersion} from './pm/versions.js';

/** After start the UI looks for updates in the background, at most once a day, and says what to run. */
export const UPDATE_ENV = 'YENA_UPDATE_CHECK';
export const NOTICE_TOPIC = 'yena.notice';
export const CHECK_EVERY_MS = 24 * 60 * 60_000;
const FILE = 'updates.json';
const START_DELAY_MS = 5_000;
const GIT_TIMEOUT_MS = 20_000;
const MAX_MODULES = 64;

export type ModuleUpdate = {name: string; from: string; to: string};
export type YenapiUpdate = {branch: string; sha?: string};
export type UpdateReport = {v: 1; checkedAt: number; yenapi?: YenapiUpdate; modules: ModuleUpdate[]; failed: number};

type Git = (args: string[], opts?: {cwd?: string; env?: Record<string, string>}) => Promise<string>;

const realGit: Git = (args, opts = {}) =>
	new Promise((resolve, reject) => {
		execFile(
			'git',
			args,
			{cwd: opts.cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: {...scrubbedEnv(process.env), ...opts.env, GIT_TERMINAL_PROMPT: '0'}},
			(err, stdout) => (err ? reject(err) : resolve(String(stdout))),
		);
	});

/** A GitHub ssh remote read over https: the container has no ssh key for it, and reading a public repo needs none. */
export function readableUrl(url: string): string {
	const scp = /^git@github\.com:([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url);
	if (scp) return `https://github.com/${scp[1]}.git`;
	const ssh = /^ssh:\/\/git@github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url);
	if (ssh) return `https://github.com/${ssh[1]}.git`;
	return url;
}

/**
 * Is the checkout behind its upstream branch? Read-only: ls-remote for the branch's commit, then whether this
 * checkout already has it in its history (a commit it does not have at all is new upstream).
 */
export async function yenapiBehind(dir: string, git: Git = realGit): Promise<YenapiUpdate | undefined> {
	const g = (args: string[]) => git(['-c', `safe.directory=${dir}`, '-C', dir, ...args]);
	const upstream = (await g(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])).trim();
	const cut = upstream.indexOf('/');
	if (cut <= 0) return undefined;
	const [remote, branch] = [upstream.slice(0, cut), upstream.slice(cut + 1)];
	const url = readableUrl((await g(['remote', 'get-url', remote])).trim());
	const line = (await git(['ls-remote', url, `refs/heads/${branch}`])).trim().split('\n')[0] ?? '';
	const sha = /^([0-9a-f]{40})\s/.exec(line)?.[1];
	if (!sha) return undefined;
	return (await contains(dir, sha, git)) ? undefined : {branch: upstream, sha};
}

/** Does the checkout's history hold this commit (pulled already)? Local only. */
async function contains(dir: string, sha: string, git: Git): Promise<boolean> {
	const g = (args: string[]) => git(['-c', `safe.directory=${dir}`, '-C', dir, ...args]);
	const known = await g(['cat-file', '-e', `${sha}^{commit}`]).then(() => true, () => false);
	return known && (await g(['merge-base', '--is-ancestor', sha, 'HEAD']).then(() => true, () => false));
}

/** a > b for plain x.y.z versions; anything unparsable is never newer. */
export function newer(a: string, b: string): boolean {
	const x = parsePlainVersion(a);
	const y = parsePlainVersion(b);
	if (!x || !y) return false;
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] as number) > (y[i] as number);
	return false;
}

/** The newest version of a module at its source's HEAD, when that is a different commit than the installed one. */
export async function newerVersion(entry: LockInfo, installed: string, git: Git = realGit): Promise<string | undefined> {
	const src = parseSource(entry.source, root, {ssh: entry.account !== undefined});
	if (src.kind !== 'git') return undefined;
	const env = entry.account === undefined ? undefined : {GIT_SSH_COMMAND: await gitSshFor(entry.account)};
	const ref = src.ref ?? 'HEAD';
	if (entry.commit !== undefined) {
		const head = (await git(['ls-remote', src.url, ref], {...(env && {env})})).trim().split(/\s/)[0];
		if (head === entry.commit) return undefined;
	}
	// A temp folder, not the modules folder: /app is read-only in image mode, and nothing installed is touched.
	const probe = await mkdtemp(path.join(tmpdir(), 'yenapi-update-check-'));
	try {
		await git(['init', '-q'], {cwd: probe});
		await git(['fetch', '-q', '--depth', '1', src.url, ref], {cwd: probe, ...(env && {env})});
		const manifest = parseManifest(await git(['show', 'FETCH_HEAD:yena.json'], {cwd: probe}));
		return newer(manifest.version, installed) ? manifest.version : undefined;
	} finally {
		await rm(probe, {recursive: true, force: true});
	}
}

export type InstalledModule = {name: string; version: string; entry: LockInfo};
export type CheckDeps = {checkouts: string[]; git?: Git; log: Logger; now?: () => number; modules?: () => Promise<InstalledModule[]>};

/** The installed modules with the lock entry (source, commit, account) they came from. */
async function installedWithSources(): Promise<InstalledModule[]> {
	const locks = await locksByOrigin();
	const entries = {...locks.image, ...locks.overlay};
	const out: InstalledModule[] = [];
	for (const m of await installedModules()) {
		const entry = entries[m.manifest.name];
		if (entry) out.push({name: m.manifest.name, version: m.manifest.version, entry});
	}
	return out;
}

export async function checkUpdates(deps: CheckDeps): Promise<UpdateReport> {
	const git = deps.git ?? realGit;
	let failed = 0;
	let yenapi: YenapiUpdate | undefined;
	const checkout = deps.checkouts.find(d => existsSync(path.join(d, '.git')));
	if (checkout) {
		try {
			yenapi = await yenapiBehind(checkout, git);
		} catch (err) {
			failed++;
			deps.log.info('update check failed', {what: 'yenapi', err});
		}
	}
	const modules: ModuleUpdate[] = [];
	for (const m of (await (deps.modules ?? installedWithSources)()).slice(0, MAX_MODULES)) {
		try {
			const to = await newerVersion(m.entry, m.version, git);
			if (to !== undefined) modules.push({name: m.name, from: m.version, to});
		} catch (err) {
			failed++;
			deps.log.info('update check failed', {what: 'module', module: m.name, err});
		}
	}
	return {v: 1, checkedAt: (deps.now ?? Date.now)(), ...(yenapi && {yenapi}), modules, failed};
}

export async function readReport(stateDir: string): Promise<UpdateReport | undefined> {
	try {
		const r = JSON.parse(await readFile(path.join(stateDir, FILE), 'utf8')) as Partial<UpdateReport>;
		if (r.v !== 1 || typeof r.checkedAt !== 'number' || !Array.isArray(r.modules) || typeof r.failed !== 'number') return undefined;
		const modules = r.modules.filter(
			(m): m is ModuleUpdate => typeof m?.name === 'string' && typeof m.from === 'string' && typeof m.to === 'string',
		);
		const sha = typeof r.yenapi?.sha === 'string' && /^[0-9a-f]{40}$/.test(r.yenapi.sha) ? r.yenapi.sha : undefined;
		const yenapi = typeof r.yenapi?.branch === 'string' ? {branch: r.yenapi.branch, ...(sha && {sha})} : undefined;
		return {v: 1, checkedAt: r.checkedAt, ...(yenapi && {yenapi}), modules, failed: r.failed};
	} catch {
		return undefined;
	}
}

export async function writeReport(stateDir: string, r: UpdateReport): Promise<void> {
	await mkdir(stateDir, {recursive: true});
	const file = path.join(stateDir, FILE);
	const tmp = `${file}.${randomUUID()}.tmp`;
	await writeFile(tmp, JSON.stringify(r), {mode: 0o600, flag: 'wx'});
	await rename(tmp, file);
}

/** What to tell the user, or nothing when everything is current. */
export function updateNotice(r: UpdateReport): StartupAlert | undefined {
	const parts: string[] = [];
	if (r.yenapi) parts.push(`yenapi (new commits on ${r.yenapi.branch})`);
	if (r.modules.length > 0) parts.push(r.modules.map(m => `${m.name} ${m.from} → ${m.to}`).join(', '));
	if (parts.length === 0) return undefined;
	return {text: `Updates: ${parts.join('; ')}`, detail: 'Run update to install them (yenapi restarts; update --check only lists them)'};
}

/** A cached report minus what was updated since (pulled commits, modules at the offered version); no network. */
export async function stillOpen(r: UpdateReport, deps: {checkouts: string[]; git?: Git; modules?: CheckDeps['modules']}): Promise<UpdateReport> {
	const git = deps.git ?? realGit;
	let yenapi = r.yenapi;
	const checkout = deps.checkouts.find(d => existsSync(path.join(d, '.git')));
	if (yenapi?.sha && checkout && (await contains(checkout, yenapi.sha, git).catch(() => false))) yenapi = undefined;
	let installed: Map<string, string> | undefined;
	try {
		installed = new Map((await (deps.modules ?? installedWithSources)()).map(m => [m.name, m.version]));
	} catch {
		installed = undefined;
	}
	const modules = installed === undefined ? r.modules : r.modules.filter(m => !installed.has(m.name) || newer(m.to, installed.get(m.name) as string));
	return {v: 1, checkedAt: r.checkedAt, ...(yenapi && {yenapi}), modules, failed: r.failed};
}

export type StartDeps = {
	stateDir: string;
	checkouts: string[];
	events: EventBus;
	log: Logger;
	env?: Readonly<Record<string, string | undefined>>;
	now?: () => number;
	delayMs?: number;
	/** The report found in the background: its alert, or undefined when nothing is offered any more. */
	onAlert?: (alert: StartupAlert | undefined) => void;
	git?: Git;
	modules?: CheckDeps['modules'];
};

/**
 * At UI start: a recent report with updates becomes a startup alert at once; an old or missing one is refreshed in
 * the background a few seconds later (never blocking the start), cached, and announced as a notice.
 */
export async function startUpdateCheck(deps: StartDeps): Promise<StartupAlert | undefined> {
	if ((deps.env ?? process.env)[UPDATE_ENV] === 'off') return undefined;
	const now = deps.now ?? Date.now;
	const cached = await readReport(deps.stateDir);
	if (cached && now() - cached.checkedAt < CHECK_EVERY_MS && now() >= cached.checkedAt) return updateNotice(await stillOpen(cached, deps));
	const timer = setTimeout(() => {
		void (async () => {
			try {
				const r = await checkUpdates({checkouts: deps.checkouts, log: deps.log, now, ...(deps.git && {git: deps.git}), ...(deps.modules && {modules: deps.modules})});
				await writeReport(deps.stateDir, r);
				deps.log.info('update check done', {yenapi: r.yenapi !== undefined, modules: r.modules.length, failed: r.failed});
				const notice = updateNotice(r);
				deps.onAlert?.(notice);
				if (notice) deps.events.emit(NOTICE_TOPIC, notice);
			} catch (err) {
				deps.log.warn('update check failed', {err});
			}
		})();
	}, deps.delayMs ?? START_DELAY_MS);
	timer.unref();
	return undefined;
}
