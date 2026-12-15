import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import type {CommandContext, Logger, ServiceHandler, StyledBlock} from '../src/api.js';
import {connectService, plainText, probe, SERVICE_DOWN, serviceSocket, startServiceServer} from '../src/service.js';

const noopLog: Logger = {error() {}, warn() {}, info() {}, debug() {}, addRedactor() {}, child: () => noopLog};
const tmp = mkdtempSync(path.join(tmpdir(), 'yena-svc-'));
after(() => rmSync(tmp, {recursive: true, force: true}));
let n = 0;
const freshDir = () => path.join(tmp, `s${n++}`);

function window(over: Partial<CommandContext> = {}) {
	const lines: string[] = [];
	const styled: (readonly StyledBlock[])[] = [];
	const ctx = {print: (t: string) => void lines.push(t), printStyled: (b: readonly StyledBlock[]) => void styled.push(b), clear() {}, exit() {}, ...over} as CommandContext;
	return {ctx, lines, styled};
}

async function serve(handler: ServiceHandler, restart = () => {}) {
	const dir = freshDir();
	const server = await startServiceServer({handler, log: noopLog, restart, dir});
	after(() => server.close());
	return {dir, file: serviceSocket(dir), server};
}

test('a command runs in the service and its output comes back to the window', async () => {
	const seen: unknown[] = [];
	const {file, dir} = await serve(async (run, io) => {
		seen.push(run);
		io.print(`hello ${run.args.join(' ')}`);
		io.printStyled([{kind: 'text', text: 'styled'}]);
	});
	assert.equal(statSync(dir).mode & 0o777, 0o700);
	const client = await connectService(file);
	assert.ok(client);
	const w = window({caller: 'chat-1'});
	await client.run({name: 'web', args: ['link'], caller: 'chat-1'}, w.ctx);
	assert.deepEqual(w.lines, ['hello link']);
	assert.deepEqual(w.styled, [[{kind: 'text', text: 'styled'}]]);
	assert.deepEqual(seen, [{name: 'web', args: ['link'], caller: 'chat-1'}]);
});

test('a question is asked in the window when it can ask, and is a no when it cannot', async () => {
	const {file} = await serve(async (_run, io) => {
		if (!io.confirm) return io.print('no confirm');
		io.print((await io.confirm('Write it?')) ? 'yes' : 'no');
	});
	const client = (await connectService(file))!;
	const asked: string[] = [];
	const yes = window({confirm: async q => (asked.push(q), true)});
	await client.run({name: 'doer', args: []}, yes.ctx);
	assert.deepEqual(asked, ['Write it?']);
	assert.deepEqual(yes.lines, ['yes']);
	const typed = window();
	await client.run({name: 'doer', args: []}, typed.ctx);
	assert.deepEqual(typed.lines, ['no confirm'], 'a line the user typed has no confirm');
});

test('an error in the service is an error in the window, with its kind', async () => {
	const {file} = await serve(async () => {
		throw Object.assign(new Error('Usage: doer status'), {kind: 'usage'});
	});
	const client = (await connectService(file))!;
	await assert.rejects(client.run({name: 'doer', args: ['x']}, window().ctx), (e: Error & {kind?: string}) => e.message === 'Usage: doer status' && e.kind === 'usage');
});

test('no service: no client; a service that went away is ESERVICEDOWN', async () => {
	assert.equal(await connectService(path.join(freshDir(), 'serve.sock')), undefined);
	const {file, server} = await serve(async () => {});
	const client = (await connectService(file))!;
	await server.close();
	await assert.rejects(client.run({name: 'web', args: []}, window().ctx), (e: Error & {code?: string}) => e.code === SERVICE_DOWN);
});

test('a second service is refused; a stale socket file is replaced', async () => {
	const {dir} = await serve(async () => {});
	await assert.rejects(startServiceServer({handler: async () => {}, log: noopLog, restart() {}, dir}), /already running/);
	const stale = freshDir();
	const first = await startServiceServer({handler: async () => {}, log: noopLog, restart() {}, dir: stale});
	await first.close();
	writeFileSync(serviceSocket(stale), '');
	const second = await startServiceServer({handler: async () => {}, log: noopLog, restart() {}, dir: stale});
	assert.equal(await probe(serviceSocket(stale)), true);
	await second.close();
});

test('a window asks the service to restart', async () => {
	let restarts = 0;
	const {file} = await serve(async () => {}, () => void restarts++);
	const client = (await connectService(file))!;
	await client.restart();
	for (let i = 0; i < 50 && restarts === 0; i++) await new Promise(r => setTimeout(r, 10));
	assert.equal(restarts, 1);
});

test('a malformed request is refused and runs nothing', async () => {
	let ran = 0;
	const {file} = await serve(async () => void ran++);
	const client = (await connectService(file))!;
	await assert.rejects(client.run({name: 'web', args: [1 as unknown as string]}, window().ctx), /invalid request/);
	assert.equal(ran, 0);
});

test('cancelling in the window aborts the run in the service', async () => {
	let aborted = false;
	const {file} = await serve(
		(_run, io) =>
			new Promise<void>(resolve => {
				io.signal.addEventListener('abort', () => {
					aborted = true;
					resolve();
				});
			}),
	);
	const client = (await connectService(file))!;
	const ac = new AbortController();
	const running = client.run({name: 'doer', args: ['bash']}, window({signal: ac.signal}).ctx);
	await new Promise(r => setTimeout(r, 30));
	ac.abort();
	await running;
	assert.equal(aborted, true);
});

test('styled output reads as plain lines in a window without printStyled', () => {
	assert.deepEqual(plainText([{kind: 'line', spans: ['a', {text: 'b', tone: 'ok'}]}, {kind: 'table', head: ['x', 'y'], rows: [['1', {text: '2'}]]}, {kind: 'rule'}]), ['ab', 'x  y', '1  2', '']);
});

test('mod lines that change modules restart the service afterwards; others and help do not', async () => {
	const {changesModules, restartingServiceAfterChange} = await import('../src/service.js');
	assert.equal(changesModules(['update', 'chat']), true);
	assert.equal(changesModules(['i', 'hyenayena/pin']), true);
	assert.equal(changesModules(['rm', 'pin']), true);
	assert.equal(changesModules(['list']), false);
	assert.equal(changesModules(['update', '--help']), false);
	assert.equal(changesModules([]), false);
	let restarts = 0;
	const printed: string[] = [];
	const ran: string[][] = [];
	const mod = restartingServiceAfterChange({name: 'mod', description: 'd', run: args => void ran.push(args)}, () => ({restart: async () => void restarts++}));
	const ctx = {print: (t: unknown) => void printed.push(String(t)), clear() {}, exit() {}};
	await mod.run(['list'], ctx);
	assert.equal(restarts, 0);
	await mod.run(['update', 'chat'], ctx);
	assert.equal(restarts, 1);
	assert.match(printed.at(-1) ?? '', /Restarted yena's service/);
	const failing = restartingServiceAfterChange({name: 'mod', description: 'd', run: () => Promise.reject(new Error('no'))}, () => ({restart: async () => void restarts++}));
	await assert.rejects(Promise.resolve(failing.run(['update'], ctx)), /no/);
	assert.equal(restarts, 1);
	const alone = restartingServiceAfterChange({name: 'mod', description: 'd', run: () => {}}, () => undefined);
	await alone.run(['update'], ctx);
	assert.deepEqual(ran, [['list'], ['update', 'chat']]);
});

test('mod reload from a one-shot run is done in the service, its lines and error coming back', async () => {
	const dir = freshDir();
	const asked: string[][] = [];
	const server = await startServiceServer({
		handler: async () => {},
		log: noopLog,
		restart() {},
		dir,
		reload: async (args, print) => {
			asked.push([...args]);
			print('Reloaded chat 1.0.0');
			if (args.includes('bad')) throw new Error('bad did not load');
		},
	});
	after(() => server.close());
	const client = (await connectService(serviceSocket(dir)))!;
	const w = window();
	await client.reload(['chat', 'claude'], w.ctx);
	assert.deepEqual(asked, [['chat', 'claude']]);
	assert.deepEqual(w.lines, ['Reloaded chat 1.0.0']);
	await assert.rejects(client.reload(['bad'], window().ctx), /bad did not load/);
});

test('a service without a reloader refuses mod reload', async () => {
	const {file} = await serve(async () => {});
	const client = (await connectService(file))!;
	await assert.rejects(client.reload(['chat'], window().ctx), /cannot reload modules/);
});
