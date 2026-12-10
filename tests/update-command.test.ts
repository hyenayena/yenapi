import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import type {CommandContext, Logger} from '../src/api.js';
import {createUpdateCommand} from '../src/update-command.js';
import {readReport, type UpdateReport} from '../src/updates.js';

const noopLog: Logger = {error() {}, warn() {}, info() {}, debug() {}, addRedactor() {}, child: () => noopLog};
const tmp = mkdtempSync(path.join(tmpdir(), 'yena-update-cmd-'));
after(() => rmSync(tmp, {recursive: true, force: true}));

const report = (over: Partial<UpdateReport> = {}): UpdateReport => ({v: 1, checkedAt: 1, modules: [], failed: 0, ...over});

function setup(r: UpdateReport, restart = true) {
	const stateDir = mkdtempSync(path.join(tmp, 'state-'));
	const lines: string[] = [];
	const calls: string[] = [];
	const ctx = {print: (l: string) => void lines.push(l)} as unknown as CommandContext;
	const command = createUpdateCommand({
		stateDir,
		checkouts: () => [],
		log: noopLog,
		check: async d => (d.modules ? {...r, modules: (await d.modules()).map(m => ({name: m.name, from: m.version, to: m.version}))} : r),
		updateModules: async names => void calls.push(`modules ${names.join(' ')}`),
		...(restart && {restartService: () => void calls.push('restart service')}),
	});
	return {command, ctx, lines, calls, stateDir};
}

test('nothing new: says so and changes nothing', async () => {
	const s = setup(report({failed: 1}));
	await s.command.run([], s.ctx);
	assert.match(s.lines.at(-1)!, /up to date \(1 could not be checked/);
	assert.deepEqual(s.calls, []);
});

test('--check only lists what is new', async () => {
	const s = setup(report({yenapi: {branch: 'origin/develop'}, modules: [{name: 'web', from: '0.2.4', to: '0.2.5'}]}));
	await s.command.run(['--check'], s.ctx);
	assert.match(s.lines.join('\n'), /yenapi: new commits on origin\/develop\nweb: 0\.2\.4 → 0\.2\.5/);
	assert.deepEqual(s.calls, []);
	await assert.rejects(Promise.resolve(s.command.run(['--check', 'x'], s.ctx)), /Usage: update/);
	await assert.rejects(Promise.resolve(s.command.run(['--check', '--check'], s.ctx)), /Usage: update/);
});

test('modules only: updates exactly the newer ones, then restarts the service', async () => {
	const s = setup(report({modules: [{name: 'web', from: '0.2.4', to: '0.2.5'}, {name: 'doer', from: '0.6.1', to: '0.7.0'}]}));
	await s.command.run([], s.ctx);
	assert.deepEqual(s.calls, ['modules web doer', 'restart service']);
	assert.deepEqual((await readReport(s.stateDir))?.modules, [], 'the start notice will not offer them again');
});

test('yenapi and modules: the modules update and the service restarts; yenapi itself is left to ./yenapi update', async () => {
	const s = setup(report({yenapi: {branch: 'origin/develop'}, modules: [{name: 'web', from: '0.2.4', to: '0.2.5'}]}));
	await s.command.run([], s.ctx);
	assert.deepEqual(s.calls, ['modules web', 'restart service']);
	assert.ok(s.lines.includes('To update yenapi itself, run ./yenapi update on the server.'));
});

test('without a service to restart it says how to restart', async () => {
	const s = setup(report({modules: [{name: 'web', from: '0.2.4', to: '0.2.5'}]}), false);
	await s.command.run([], s.ctx);
	assert.deepEqual(s.calls, ['modules web']);
	assert.match(s.lines.at(-1)!, /Restart the yenapi service \(\.\/yenapi restart\)/);
});

test('--yenapi-only leaves the modules alone and points at ./yenapi update', async () => {
	const s = setup(report({yenapi: {branch: 'origin/develop'}, modules: [{name: 'web', from: '0.2.4', to: '0.2.5'}]}));
	await s.command.run(['--yenapi-only'], s.ctx);
	assert.deepEqual(s.calls, []);
	assert.equal(s.lines.at(-1), 'To update yenapi itself, run ./yenapi update on the server.');
	assert.doesNotMatch(s.lines.join('\n'), /web/);
	assert.equal(await readReport(s.stateDir), undefined, 'the cached report is not overwritten');
});

test('--yenapi-only with yenapi current says so and touches nothing', async () => {
	const s = setup(report({modules: [{name: 'web', from: '0.2.4', to: '0.2.5'}]}));
	await s.command.run(['--yenapi-only', '--check'], s.ctx);
	assert.equal(s.lines.at(-1), 'yenapi is up to date');
	assert.deepEqual(s.calls, []);
});
