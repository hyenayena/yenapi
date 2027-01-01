import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {clearDevFailure, devLaunchTarget, readDevFailure, runDevChild, writeDevFailure} from '../src/dev-launch.js';

const dev = {mode: 'dev' as const, devRoot: '/workplace/yenapi'};
const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({YENA_DATA: '/data', ...extra});

test('devLaunchTarget starts the dev root only from another root, with YENA_DATA, not stable, not as the child', () => {
	assert.equal(devLaunchTarget(env(), '/app', dev), '/workplace/yenapi');
	assert.equal(devLaunchTarget(env(), '/app', {...dev, mode: 'image'}), undefined);
	assert.equal(devLaunchTarget(env(), '/workplace/yenapi/', dev), undefined);
	assert.equal(devLaunchTarget(env({YENA_STABLE: '1'}), '/app', dev), undefined);
	assert.equal(devLaunchTarget(env({YENA_DEV_CHILD: '1'}), '/app', dev), undefined);
	assert.equal(devLaunchTarget({}, '/app', dev), undefined);
});

test('the failure record is sanitized, capped, read back and cleared', async () => {
	const dir = path.join(await realpath(await mkdtemp(path.join(tmpdir(), 'yena-devfail-'))), 'host');
	const ESC = String.fromCharCode(27);
	await writeDevFailure(dir, {devRoot: '/w', pid: 7, name: 'TypeError', message: `bad ${ESC}[31mred${ESC}[0m`, stack: 'x'.repeat(20_000)});
	const rec = await readDevFailure(dir);
	assert.equal(rec?.message, 'bad red');
	assert.equal(rec?.pid, 7);
	assert.ok((rec?.stack?.length ?? 0) < 9 * 1024);
	assert.match(rec?.stack ?? '', /…\[truncated \d+ chars\]$/);
	assert.match(rec?.at ?? '', /^\d{4}-\d\d-\d\dT/);
	await clearDevFailure(dir);
	assert.equal(await readDevFailure(dir), undefined);
});

async function launched(script: string, service: boolean, env: Record<string, string> = {}) {
	const root = await realpath(await mkdtemp(path.join(tmpdir(), 'yena-devrun-')));
	await mkdir(path.join(root, 'src'));
	await writeFile(path.join(root, 'src', 'cli.ts'), `process.send!({type: 'ready'});\n${script}`);
	await symlink(path.resolve('node_modules'), path.join(root, 'node_modules'));
	const stateDir = path.join(root, 'state');
	const outcome = await runDevChild({devRoot: root, args: [], env: {...process.env, ...env}, stateDir, ...(service && {restartStatus: 75})});
	return {outcome, failure: await readDevFailure(stateDir)};
}

test('a service that ends soon after its start falls back; a restart it asked for and a later end do not', async () => {
	const crash = 'setTimeout(() => process.exit(1), 50);';
	const r = await launched(crash, true);
	assert.equal(r.outcome.kind, 'failed');
	assert.match(r.failure?.message ?? '', /exited with code 1, 1 s after its start; the log has the error/);
	assert.deepEqual((await launched('setTimeout(() => process.exit(75), 50);', true)).outcome, {kind: 'done', code: 75});
	assert.deepEqual((await launched(crash, true, {YENA_DEV_RAN_MS: '1'})).outcome, {kind: 'done', code: 1});
	assert.deepEqual((await launched(crash, false)).outcome, {kind: 'done', code: 1});
});
