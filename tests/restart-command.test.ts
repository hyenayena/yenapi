import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {CommandContext} from '../src/api.js';
import {createRestartCommand} from '../src/restart-command.js';

const ctx = {print() {}} as unknown as CommandContext;

test('restart asks, starts yena apart first and restarts only when that worked', async () => {
	const calls: string[] = [];
	let broken = false;
	const cmd = createRestartCommand({
		check: async () => {
			calls.push('check');
			if (broken) throw new Error('syntax error');
		},
		restart: async () => void calls.push('restart'),
	});
	assert.equal(cmd.agent, 'confirm');
	await cmd.run([], ctx);
	assert.deepEqual(calls, ['check', 'restart']);
	broken = true;
	await assert.rejects(async () => cmd.run([], ctx), /Not restarted, yena would not start now: syntax error/);
	assert.deepEqual(calls, ['check', 'restart', 'check']);
	await assert.rejects(async () => cmd.run(['now'], ctx), /Usage: restart/);
});
