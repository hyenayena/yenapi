import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, realpath, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {CommandContext} from '../src/api.js';
import {checkDevRoot, DEFAULT_DEV_ROOT, readMode, runningMode, writeMode} from '../src/mode.js';
import {logLevelSetting} from '../src/log-command.js';
import {createHostLogger} from '../src/log/index.js';
import {createModeCommand} from '../src/mode-command.js';

const temp = async (prefix: string) => realpath(await mkdtemp(path.join(tmpdir(), prefix)));

async function devRoot(): Promise<string> {
	const dir = await temp('yena-devroot-');
	await mkdir(path.join(dir, 'src'), {recursive: true});
	await writeFile(path.join(dir, 'src', 'cli.ts'), '');
	await mkdir(path.join(dir, 'node_modules'));
	await mkdir(path.join(dir, 'modules', 'core'), {recursive: true});
	return dir;
}

test('readMode: a missing or broken file means the image at the default dev root', async () => {
	const dir = await temp('yena-mode-');
	assert.deepEqual(await readMode(dir), {mode: 'image', devRoot: DEFAULT_DEV_ROOT});
	await writeFile(path.join(dir, 'mode.json'), '{nope');
	assert.deepEqual(await readMode(dir), {mode: 'image', devRoot: DEFAULT_DEV_ROOT});
	await writeFile(path.join(dir, 'mode.json'), JSON.stringify({mode: 'weird', devRoot: 'relative'}));
	assert.deepEqual(await readMode(dir), {mode: 'image', devRoot: DEFAULT_DEV_ROOT});
});

test('writeMode then readMode round-trips and creates the state dir', async () => {
	const dir = path.join(await temp('yena-mode-'), 'host');
	await writeMode(dir, {mode: 'dev', devRoot: '/w/yenapi'});
	assert.deepEqual(await readMode(dir), {mode: 'dev', devRoot: '/w/yenapi'});
});

test('checkDevRoot names what is missing', async () => {
	const ok = await devRoot();
	await checkDevRoot(ok);
	const empty = await temp('yena-devroot-');
	await assert.rejects(checkDevRoot(empty), /cannot run yena: missing src\/cli\.ts, node_modules, modules\/core/);
	await assert.rejects(checkDevRoot('rel/path'), /absolute path/);
});

test('runningMode is dev only when the code root is the dev root', () => {
	assert.equal(runningMode('/workplace/yenapi/', {mode: 'image', devRoot: '/workplace/yenapi'}), 'dev');
	assert.equal(runningMode('/app', {mode: 'dev', devRoot: '/workplace/yenapi'}), 'image');
});

function ctx() {
	const lines: string[] = [];
	return {lines, ctx: {print: (l: string) => void lines.push(l)} as unknown as CommandContext};
}

test('mode dev validates, saves and says it takes effect on the next start; it persists', async () => {
	const state = await temp('yena-mode-');
	const dev = await devRoot();
	const cmd = await createModeCommand({stateDir: state, codeRoot: '/app', writable: true});
	const out = ctx();
	await cmd.run(['dev', dev], out.ctx);
	assert.deepEqual(out.lines, [`Start from: dev (${dev}). Takes effect on the next start (restart).`]);
	assert.deepEqual(JSON.parse(await readFile(path.join(state, 'mode.json'), 'utf8')), {mode: 'dev', devRoot: dev});

	const again = await createModeCommand({stateDir: state, codeRoot: '/app', writable: true});
	const shown = ctx();
	await again.run([], shown.ctx);
	assert.deepEqual(shown.lines, [`Start from: dev (${dev})`, 'Running now: image (/app)', 'Takes effect on the next start (restart).']);
});

test('mode dev refuses a root that cannot start and keeps the old state', async () => {
	const state = await temp('yena-mode-');
	const cmd = await createModeCommand({stateDir: state, codeRoot: '/app', writable: true});
	const empty = await temp('yena-devroot-');
	await assert.rejects(async () => cmd.run(['dev', empty], ctx().ctx), /cannot run yena/);
	assert.equal((await readMode(state)).mode, 'image');
});

test('mode dev refuses a working copy without a module that runs now, and names the older ones', async () => {
	const state = await temp('yena-mode-');
	const dev = await devRoot();
	const has = async (name: string, version: string, dependencies = {}) => {
		await mkdir(path.join(dev, 'modules', name), {recursive: true});
		await writeFile(path.join(dev, 'modules', name, 'yena.json'), JSON.stringify({name, version, dependencies}));
	};
	await has('core', '1.0.0');
	await has('claude', '1.0.0', {chat: {source: 'chat', version: '^1.0.0'}});
	const running = ['core', 'chat', 'claude'].map(name => ({name, version: '1.2.0'}));
	const cmd = await createModeCommand({stateDir: state, codeRoot: '/app', writable: true, modules: async () => running});
	await assert.rejects(async () => cmd.run(['dev', dev], ctx().ctx), /chat \(not in its modules\/\)\n {2}claude \(claude needs chat[^]*--without/);
	await assert.rejects(async () => cmd.settings!.settings[0]!.set('dev'), /missing|without modules/);
	assert.equal((await readMode(state)).mode, 'image');
	const out = ctx();
	await cmd.run(['dev', dev, '--without'], out.ctx);
	assert.equal(out.lines[0], 'Older there than what runs now: core 1.0.0 (runs 1.2.0)');
	assert.equal((await readMode(state)).mode, 'dev');
	await has('chat', '1.2.0');
	await cmd.run(['dev', dev], ctx().ctx);
	await assert.rejects(async () => cmd.run(['dev', '--nope'], ctx().ctx), /Usage/);
});

test('without YENA_DATA the mode cannot be saved', async () => {
	const cmd = await createModeCommand({stateDir: await temp('yena-mode-'), codeRoot: '/app', writable: false});
	await assert.rejects(async () => cmd.run(['image'], ctx().ctx), /needs YENA_DATA/);
});

test('the settings tab reads and saves the same state, and tells the running mode', async () => {
	const state = await temp('yena-mode-');
	const dev = await devRoot();
	await writeMode(state, {mode: 'image', devRoot: dev});
	const cmd = await createModeCommand({stateDir: state, codeRoot: dev, writable: true});
	const setting = cmd.settings!.settings[0]!;
	assert.equal(cmd.settings!.title, 'Yena');
	assert.equal(await setting.get(), 'image');
	assert.match(setting.description ?? '', new RegExp(`next start \\(restart\\)\\. Running now: dev, ${dev}`));
	await setting.set('dev');
	assert.equal(await cmd.settings!.settings[0]!.get(), 'dev');
	assert.equal((await readMode(state)).mode, 'dev');
	const done = ctx();
	await cmd.run(['image'], done.ctx);
	assert.deepEqual(done.lines, ['Start from: image. Takes effect on the next start (restart).']);
});

test('agent policy: show is safe, switching asks', async () => {
	const cmd = await createModeCommand({stateDir: await temp('yena-mode-'), codeRoot: '/app', writable: true});
	const policy = Object.fromEntries((cmd.subcommands ?? []).map(s => [s.name, s.agent]));
	assert.deepEqual(policy, {show: 'safe', image: 'confirm', dev: 'confirm'});
	assert.equal(cmd.agent, 'confirm');
});

test('mode help goes to core through ctx.showHelp, or prints the usage without it', async () => {
	const cmd = await createModeCommand({stateDir: await temp('yena-mode-'), codeRoot: '/app', writable: true});
	const paths: (string[] | undefined)[] = [];
	const {ctx: base} = ctx();
	await cmd.run(['help'], {...base, showHelp: (path?: string[]) => void paths.push(path)});
	assert.deepEqual(paths, [undefined]);
	const plain = ctx();
	await cmd.run(['help'], plain.ctx);
	assert.deepEqual(plain.lines, ['mode [subcommand]']);
});

test('an unknown subcommand is a usage error', async () => {
	const cmd = await createModeCommand({stateDir: await temp('yena-mode-'), codeRoot: '/app', writable: true});
	await assert.rejects(Promise.resolve(cmd.run(['nope'], ctx().ctx)), (error: Error & {kind?: string}) => error.kind === 'usage');
});

test('the Yena tab carries the extra settings after the mode row', async () => {
	const state = await temp('yena-mode-');
	const extra = {key: 'x', label: 'X', options: [{value: 'a', label: 'A'}], get: () => 'a', set: () => {}};
	const cmd = await createModeCommand({stateDir: state, codeRoot: '/app', writable: true, extraSettings: () => [extra]});
	assert.deepEqual(cmd.settings!.settings.map(s => s.key), ['mode', 'x']);
});

test('the Yena tab shows the log level row; env-fixed it is read-only and refuses set', async () => {
	const state = await temp('yena-mode-');
	for (const env of [{}, {YENA_LOG_LEVEL: 'debug'}]) {
		const logger = createHostLogger({root: state, env, onWarn: () => {}});
		const opts = {logger, stateDir: state, writable: true};
		const cmd = await createModeCommand({stateDir: state, codeRoot: '/app', writable: true, extraSettings: () => [logLevelSetting(opts)]});
		const row = cmd.settings!.settings.find(s => s.key === 'log-level')!;
		assert.equal(row.label, 'Log level');
		if (Object.keys(env).length === 0) assert.equal(row.readOnly, undefined);
		else {
			assert.ok(row.readOnly);
			await assert.rejects(Promise.resolve().then(() => row.set('info')), /YENA_LOG_LEVEL/);
		}
	}
});
