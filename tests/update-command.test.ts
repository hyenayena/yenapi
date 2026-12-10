import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import type {CommandContext, Logger} from '../src/api.js';
import {createReload, RELOAD_STATUS, UPDATE_STATUS} from '../src/reload.js';
import {createUpdateCommand} from '../src/update-command.js';
import {readReport, type UpdateReport} from '../src/updates.js';

const noopLog: Logger = {error() {}, warn() {}, info() {}, debug() {}, addRedactor() {}, child: () => noopLog};
const tmp = mkdtempSync(path.join(tmpdir(), 'yena-update-cmd-'));
after(() => rmSync(tmp, {recursive: true, force: true}));

const report = (over: Partial<UpdateReport> = {}): UpdateReport => ({v: 1, checkedAt: 1, modules: [], failed: 0, ...over});

function setup(r: UpdateReport, restarts: {updateYenapi?: boolean; reload?: boolean} = {}, headless = false) {
	const stateDir = mkdtempSync(path.join(tmp, 'state-'));
	const lines: string[] = [];
	const calls: string[] = [];
	let exited = false;
	const ctx = {print: (l: string) => void lines.push(l), exit: () => void (exited = true), ...(headless && {headless: true})} as unknown as CommandContext;
	const command = createUpdateCommand({
		stateDir,
		checkouts: () => [],
		log: noopLog,
		check: async d => (d.modules ? {...r, modules: (await d.modules()).map(m => ({name: m.name, from: m.version, to: m.version}))} : r),
		updateModules: async names => void calls.push(`modules ${names.join(' ')}`),
		restarts: () => ({
			...(restarts.updateYenapi && {updateYenapi: () => void calls.push('update yena')}),
			...(restarts.reload && {reload: () => void calls.push('reload')}),
		}),
	});
	return {command, ctx, lines, calls, stateDir, exited: () => exited};
}

test('nothing new: says so and changes nothing', async () => {
	const s = setup(report({failed: 1}), {updateYenapi: true, reload: true});
	await s.command.run([], s.ctx);
	assert.match(s.lines.at(-1)!, /up to date \(1 could not be checked/);
	assert.deepEqual(s.calls, []);
	assert.equal(s.exited(), false);
});

test('--check only lists what is new', async () => {
	const s = setup(report({yenapi: {branch: 'origin/develop'}, modules: [{name: 'web', from: '0.2.4', to: '0.2.5'}]}), {updateYenapi: true, reload: true});
	await s.command.run(['--check'], s.ctx);
	assert.match(s.lines.join('\n'), /yenapi: new commits on origin\/develop\nweb: 0\.2\.4 → 0\.2\.5/);
	assert.deepEqual(s.calls, []);
	await assert.rejects(Promise.resolve(s.command.run(['--check', 'x'], s.ctx)), /Usage: update/);
	await assert.rejects(Promise.resolve(s.command.run(['--check', '--check'], s.ctx)), /Usage: update/);
});

test('modules only: updates exactly the newer ones, then reloads', async () => {
	const s = setup(report({modules: [{name: 'web', from: '0.2.4', to: '0.2.5'}, {name: 'doer', from: '0.6.1', to: '0.7.0'}]}), {updateYenapi: true, reload: true});
	await s.command.run([], s.ctx);
	assert.deepEqual(s.calls, ['modules web doer', 'reload']);
	assert.equal(s.exited(), true);
	assert.deepEqual((await readReport(s.stateDir))?.modules, [], 'the start notice will not offer them again');
});

test('yena and modules: modules first, then the app exits for the script to update yena', async () => {
	const s = setup(report({yenapi: {branch: 'origin/develop'}, modules: [{name: 'web', from: '0.2.4', to: '0.2.5'}]}), {updateYenapi: true, reload: true});
	await s.command.run([], s.ctx);
	assert.deepEqual(s.calls, ['modules web', 'update yena']);
	assert.equal(s.exited(), true);
});

test('without the yena script it cannot restart: modules update, yena is left to ./yenapi update', async () => {
	const s = setup(report({yenapi: {branch: 'origin/develop'}, modules: [{name: 'web', from: '0.2.4', to: '0.2.5'}]}));
	await s.command.run([], s.ctx);
	assert.deepEqual(s.calls, ['modules web']);
	assert.equal(s.exited(), false);
	assert.match(s.lines.at(-1)!, /\.\/yenapi update on the host/);
	const h = setup(report({modules: [{name: 'web', from: '0.2.4', to: '0.2.5'}]}), {updateYenapi: true, reload: true}, true);
	await h.command.run([], h.ctx);
	assert.deepEqual(h.calls, ['modules web'], 'a headless run never ends the app');
	assert.match(h.lines.at(-1)!, /Restart yenapi/);
});

test('the update request exits with 76, a reload with 75', () => {
	for (const status of [UPDATE_STATUS, RELOAD_STATUS]) {
		const codes: number[] = [];
		const request = createReload({log: noopLog, setExitCode: c => void codes.push(c), exit: () => {}, delayMs: 1_000_000, ...(status === UPDATE_STATUS && {status})});
		request();
		request();
		assert.deepEqual(codes, [status]);
	}
});

test('--yenapi-only leaves the modules alone and updates yena', async () => {
	const s = setup(report({yenapi: {branch: 'origin/develop'}, modules: [{name: 'web', from: '0.2.4', to: '0.2.5'}]}), {updateYenapi: true, reload: true});
	await s.command.run(['--yenapi-only'], s.ctx);
	assert.deepEqual(s.calls, ['update yena']);
	assert.equal(s.exited(), true);
	assert.doesNotMatch(s.lines.join('\n'), /web/);
	assert.equal(await readReport(s.stateDir), undefined, 'the cached report is not overwritten');
});

test('--yenapi-only with yena current says so and touches nothing', async () => {
	const s = setup(report({modules: [{name: 'web', from: '0.2.4', to: '0.2.5'}]}), {updateYenapi: true, reload: true});
	await s.command.run(['--yenapi-only', '--check'], s.ctx);
	assert.equal(s.lines.at(-1), 'yenapi is up to date');
	assert.deepEqual(s.calls, []);
});
