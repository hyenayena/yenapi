import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import type {Logger} from '../src/api.js';
import {createEventBus} from '../src/events.js';
import {CHECK_EVERY_MS, newer, newerVersion, NOTICE_TOPIC, readableUrl, readReport, startUpdateCheck, stillOpen, updateNotice, yenapiBehind} from '../src/updates.js';

const noopLog: Logger = {error() {}, warn() {}, info() {}, debug() {}, addRedactor() {}, child: () => noopLog};
const tmp = mkdtempSync(path.join(tmpdir(), 'yena-updates-'));
after(() => rmSync(tmp, {recursive: true, force: true}));

const git = (cwd: string, ...args: string[]) =>
	execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', '-c', `safe.directory=*`, ...args], {cwd, stdio: 'pipe'}).toString();

function repos(name: string) {
	const base = path.join(tmp, name);
	const remote = path.join(base, 'remote.git');
	const mine = path.join(base, 'mine');
	const other = path.join(base, 'other');
	execFileSync('mkdir', ['-p', base]);
	git(base, 'init', '-q', '--bare', remote);
	git(base, 'clone', '-q', remote, mine);
	writeFileSync(path.join(mine, 'a'), '1');
	git(mine, 'add', 'a');
	git(mine, 'commit', '-q', '-m', 'one');
	git(mine, 'push', '-q', '-u', 'origin', 'HEAD:main');
	git(base, 'clone', '-q', remote, other);
	return {mine, other};
}

const commit = (dir: string, text: string) => {
	writeFileSync(path.join(dir, text), text);
	git(dir, 'add', text);
	git(dir, 'commit', '-q', '-m', text);
};

test('a checkout level with its upstream, or ahead of it, has no update; one behind has', async () => {
	const {mine, other} = repos('behind');
	assert.equal(await yenapiBehind(mine), undefined, 'level');
	commit(mine, 'local');
	assert.equal(await yenapiBehind(mine), undefined, 'ahead: only unpushed commits');
	commit(other, 'upstream');
	git(other, 'push', '-q', 'origin', 'HEAD:main');
	const behind = await yenapiBehind(mine);
	assert.equal(behind?.branch, 'origin/main', 'the new commit is unknown here');
	assert.match(behind?.sha ?? '', /^[0-9a-f]{40}$/);
	git(mine, 'fetch', '-q');
	assert.equal((await yenapiBehind(mine))?.branch, 'origin/main', 'fetched but not merged is still behind');
	git(mine, 'pull', '-q', '--rebase');
	assert.equal(await yenapiBehind(mine), undefined, 'pulled');
	assert.equal((await stillOpen({v: 1, checkedAt: 0, yenapi: behind!, modules: [], failed: 0}, {checkouts: [mine], modules: async () => []})).yenapi, undefined, 'a cached offer goes once pulled');
});

test('a checkout without an upstream is not checked', async () => {
	const dir = path.join(tmp, 'lonely');
	execFileSync('mkdir', ['-p', dir]);
	git(dir, 'init', '-q');
	await assert.rejects(yenapiBehind(dir));
});

test('GitHub ssh remotes are read over https; others stay as they are', () => {
	assert.equal(readableUrl('git@github.com:hyenayena/yenapi.git'), 'https://github.com/hyenayena/yenapi.git');
	assert.equal(readableUrl('git@github.com:hyenayena/yenapi'), 'https://github.com/hyenayena/yenapi.git');
	assert.equal(readableUrl('ssh://git@github.com/a/b.git'), 'https://github.com/a/b.git');
	assert.equal(readableUrl('https://gitlab.com/a/b.git'), 'https://gitlab.com/a/b.git');
	assert.equal(readableUrl('git@gitlab.com:a/b.git'), 'git@gitlab.com:a/b.git');
});

test('versions compare as numbers', () => {
	assert.equal(newer('0.10.0', '0.9.9'), true);
	assert.equal(newer('0.9.9', '0.10.0'), false);
	assert.equal(newer('1.0.0', '1.0.0'), false);
	assert.equal(newer('x', '1.0.0'), false);
});

test('the notice names what is new and the command that updates it', () => {
	assert.equal(updateNotice({v: 1, checkedAt: 0, modules: [], failed: 2}), undefined);
	const n = updateNotice({v: 1, checkedAt: 0, yenapi: {branch: 'origin/develop'}, modules: [{name: 'web', from: '0.3.1', to: '0.4.0'}, {name: 'doer', from: '0.6.1', to: '0.7.0'}], failed: 0});
	assert.equal(n?.text, 'Updates: yenapi (new commits on origin/develop); web 0.3.1 → 0.4.0, doer 0.6.1 → 0.7.0');
	assert.equal(n?.detail, 'Run update to install them (yenapi restarts; update --check only lists them)');
});

test('a fresh cached report is shown at once and not checked again; off checks nothing', async () => {
	const stateDir = path.join(tmp, 'state');
	execFileSync('mkdir', ['-p', stateDir]);
	const now = 1_000_000_000_000;
	writeFileSync(path.join(stateDir, 'updates.json'), JSON.stringify({v: 1, checkedAt: now - 1000, modules: [{name: 'web', from: '1.0.0', to: '1.1.0'}], failed: 0}));
	let gitCalls = 0;
	const fakeGit = async () => {
		gitCalls++;
		return '';
	};
	const events = createEventBus();
	const alert = await startUpdateCheck({stateDir, checkouts: [], events, log: noopLog, now: () => now, delayMs: 0, git: fakeGit, modules: async () => [{name: 'web', version: '1.0.0', entry: {source: 'web', version: '1.0.0'}}]});
	assert.match(alert?.text ?? '', /web 1\.0\.0 → 1\.1\.0/);
	await new Promise(r => setTimeout(r, 20));
	assert.equal(gitCalls, 0);
	assert.equal(await startUpdateCheck({stateDir, checkouts: [], events, log: noopLog, env: {YENA_UPDATE_CHECK: 'off'}}), undefined);
});

test('an old report is checked again in the background, cached, and a notice is sent', async () => {
	const stateDir = path.join(tmp, 'state-old');
	execFileSync('mkdir', ['-p', stateDir]);
	const now = 2_000_000_000_000;
	writeFileSync(path.join(stateDir, 'updates.json'), JSON.stringify({v: 1, checkedAt: now - CHECK_EVERY_MS - 1, modules: [], failed: 0}));
	const {mine, other} = repos('notice');
	commit(other, 'new');
	git(other, 'push', '-q', 'origin', 'HEAD:main');
	const events = createEventBus();
	const notices: unknown[] = [];
	events.on(NOTICE_TOPIC, p => notices.push(p));
	assert.equal(await startUpdateCheck({stateDir, checkouts: [mine], events, log: noopLog, now: () => now, delayMs: 0, modules: async () => []}), undefined);
	for (let i = 0; i < 200 && notices.length === 0; i++) await new Promise(r => setTimeout(r, 25));
	assert.match((notices[0] as {text: string}).text, /yenapi \(new commits on origin\/main\)/);
	const saved = await readReport(stateDir);
	assert.equal(saved?.checkedAt, now);
	assert.equal(saved?.yenapi?.branch, 'origin/main');
});

test('a damaged report reads as none', async () => {
	const stateDir = path.join(tmp, 'state-bad');
	execFileSync('mkdir', ['-p', stateDir]);
	writeFileSync(path.join(stateDir, 'updates.json'), '{"v":2}');
	assert.equal(await readReport(stateDir), undefined);
});

test('a module is newer only when its source has a higher version than the one installed', async () => {
	const {mine} = repos('module');
	const manifest = (version: string) => writeFileSync(path.join(mine, 'yena.json'), JSON.stringify({name: 'm', version}));
	manifest('1.0.0');
	git(mine, 'add', 'yena.json');
	git(mine, 'commit', '-q', '-m', 'v1');
	git(mine, 'push', '-q', 'origin', 'HEAD:main');
	const first = git(mine, 'rev-parse', 'HEAD').trim();
	const source = `file://${path.join(tmp, 'module', 'remote.git')}`;
	const realGit = undefined;
	assert.equal(await newerVersion({source, version: '1.0.0', commit: first}, '1.0.0', realGit), undefined, 'the same commit is not fetched');
	manifest('1.2.0');
	git(mine, 'commit', '-q', '-am', 'v1.2');
	git(mine, 'push', '-q', 'origin', 'HEAD:main');
	assert.equal(await newerVersion({source, version: '1.0.0', commit: first}, '1.0.0', realGit), '1.2.0');
	assert.equal(await newerVersion({source, version: '1.0.0'}, '1.2.0', realGit), undefined, 'a local copy already at that version');
	assert.equal(await newerVersion({source: './local', version: '1.0.0'}, '1.0.0', realGit), undefined, 'a folder source is never checked');
});

test('a cached module offer goes once that version is installed', async () => {
	const r = {v: 1 as const, checkedAt: 0, modules: [{name: 'web', from: '1.0.0', to: '1.1.0'}, {name: 'doer', from: '0.6.0', to: '0.7.0'}], failed: 0};
	const open = await stillOpen(r, {checkouts: [], modules: async () => [{name: 'web', version: '1.1.0', entry: {source: 'web', version: '1.1.0'}}, {name: 'doer', version: '0.6.0', entry: {source: 'doer', version: '0.6.0'}}]});
	assert.deepEqual(open.modules.map(m => m.name), ['doer']);
});
