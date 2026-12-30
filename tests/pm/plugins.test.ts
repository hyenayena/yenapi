import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {Command, EventBus, Logger, PluginHost} from '../../src/api.js';
import {createEventBus} from '../../src/events.js';
import type {Manifest} from '../../src/pm/manifest.js';
import {loadPlugins} from '../../src/pm/plugins.js';
import {createCredentialBroker} from '../../src/credentials.js';
import {createRulesSlot} from '../../src/rules-provider.js';

type Spec = {name: string; source?: string; runtime?: string; entry?: string | null; credentials?: Record<string, string>};

const cmd = (name: string) => `{name: '${name}', description: '', run() {}}`;
const ok = (...names: string[]) => `export default () => [${names.map(cmd).join(', ')}];`;

async function setup(specs: Spec[], extra?: (base: string) => Promise<void>) {
	const base = await realpath(await mkdtemp(path.join(tmpdir(), 'yena-plugins-')));
	const modules: {dir: string; manifest: Manifest}[] = [];
	for (const spec of specs) {
		const dir = path.join(base, 'modules', spec.name);
		await mkdir(dir, {recursive: true});
		if (spec.source !== undefined) await writeFile(path.join(dir, 'index.mjs'), spec.source);
		const entry = spec.entry === null ? undefined : (spec.entry ?? 'index.mjs');
		modules.push({
			dir,
			manifest: {name: spec.name, version: '1.0.0', runtime: spec.runtime ?? 'node', entry, credentials: spec.credentials} as unknown as Manifest,
		});
	}
	await extra?.(base);
	return {base, modules};
}

async function load(
	modules: {dir: string; manifest: Manifest}[],
	base: string,
	over: Partial<Parameters<typeof loadPlugins>[0]> = {},
) {
	const logs: string[] = [];
	const events = createEventBus();
	const commands = await loadPlugins({
		modules,
		host: {commands: [{name: 'mod', description: '', run() {}}]},
		events,
		dataDirFor: async name => path.join(base, 'data', name),
		log: line => logs.push(line),
		...over,
	});
	return {commands, logs, events};
}

const names = (commands: Command[]) => commands.map(c => c.name);

test('loads plugins in name order with their own data dir and the shared bus', async () => {
	const probe = `export default host => [{name: 'a-cmd', description: '', run() {}, host}];`;
	const {base, modules} = await setup([
		{name: 'b', source: ok('b-cmd')},
		{name: 'a', source: probe},
	]);
	const {commands, logs, events} = await load(modules, base);
	assert.deepEqual(names(commands), ['a-cmd', 'b-cmd']);
	assert.deepEqual(logs, []);
	const host = (commands[0] as unknown as {host: {dataDir: string; events: EventBus}}).host;
	assert.equal(host.dataDir, path.join(base, 'data', 'a'));
	// The module's view of the bus (its subscriptions are kept for a reload) reaches the shared one both ways.
	const seen: unknown[] = [];
	host.events.on('t', p => seen.push(`module ${String(p)}`));
	events.on('t', p => seen.push(`host ${String(p)}`));
	events.emit('t', 1);
	host.events.emit('t', 2);
	assert.deepEqual(seen, ['module 1', 'host 1', 'module 2', 'host 2']);
});

test('passes the build info to every plugin, and omits it when the host has none', async () => {
	const probe = (name: string) => `export default host => [{name: '${name}', description: '', run() {}, host}];`;
	const {base, modules} = await setup([
		{name: 'a', source: probe('a-cmd')},
		{name: 'b', source: probe('b-cmd')},
	]);
	const build = {version: '1.2.3', modules: [{name: 'a', version: '1.0.0'}]};
	const hostOf = (c: Command) => (c as unknown as {host: {build?: unknown}}).host;
	const {commands} = await load(modules, base, {build});
	assert.deepEqual(commands.map(c => hostOf(c).build), [build, build]);
	const {commands: bare} = await load(modules, base);
	assert.equal('build' in hostOf(bare[0]!), false);
});

test('missing entry file is skipped and others load', async () => {
	const {base, modules} = await setup([{name: 'x'}, {name: 'y', source: ok('y')}]);
	const {commands, logs} = await load(modules, base);
	assert.deepEqual(names(commands), ['y']);
	assert.match(logs[0] ?? '', /plugin "x" skipped/);
});

test('entry escaping with ../ is skipped', async () => {
	const {base, modules} = await setup([{name: 'x', entry: '../../x.mjs'}], async b => {
		await writeFile(path.join(b, 'x.mjs'), ok('x'));
	});
	const {commands, logs} = await load(modules, base);
	assert.deepEqual(commands, []);
	assert.match(logs[0] ?? '', /plugin "x" skipped/);
});

test('entry escaping through a symlink is skipped', async () => {
	const {base, modules} = await setup([{name: 'x', entry: 'link.mjs'}], async b => {
		await writeFile(path.join(b, 'outside.mjs'), ok('x'));
		await symlink(path.join(b, 'outside.mjs'), path.join(b, 'modules', 'x', 'link.mjs'));
	});
	const {commands, logs} = await load(modules, base);
	assert.deepEqual(commands, []);
	assert.match(logs[0] ?? '', /points outside the module/);
});

test('throwing and rejecting plugins are skipped', async () => {
	const {base, modules} = await setup([
		{name: 'a', source: `export default () => { throw new Error('sync boom'); };`},
		{name: 'b', source: `export default async () => { throw new Error('async boom'); };`},
		{name: 'c', source: ok('c')},
	]);
	const {commands, logs} = await load(modules, base);
	assert.deepEqual(names(commands), ['c']);
	assert.equal(logs.length, 2);
});

test('plugin without a default function is skipped', async () => {
	const {base, modules} = await setup([{name: 'a', source: 'export const x = 1;'}]);
	const {commands, logs} = await load(modules, base);
	assert.deepEqual(commands, []);
	assert.match(logs[0] ?? '', /default function/);
});

test('non-array result and invalid items are skipped', async () => {
	const {base, modules} = await setup([
		{name: 'a', source: `export default () => 42;`},
		{name: 'b', source: `export default () => [{name: 'b'}];`},
		{name: 'c', source: `export default () => [{name: '', run() {}}];`},
	]);
	const {commands, logs} = await load(modules, base);
	assert.deepEqual(commands, []);
	assert.equal(logs.length, 3);
});

test('duplicate across plugins skips the later plugin entirely', async () => {
	const {base, modules} = await setup([
		{name: 'a', source: ok('dup', 'a-only')},
		{name: 'b', source: ok('b-only', 'dup')},
	]);
	const {commands, logs} = await load(modules, base);
	assert.deepEqual(names(commands), ['dup', 'a-only']);
	assert.match(logs[0] ?? '', /plugin "b" skipped/);
});

test('duplicate against a host command is skipped', async () => {
	const {base, modules} = await setup([{name: 'a', source: ok('mod')}]);
	const {commands, logs} = await load(modules, base);
	assert.deepEqual(commands, []);
	assert.equal(logs.length, 1);
});

test('duplicate inside one plugin is skipped', async () => {
	const {base, modules} = await setup([{name: 'a', source: ok('x', 'x')}]);
	const {commands, logs} = await load(modules, base);
	assert.deepEqual(commands, []);
	assert.equal(logs.length, 1);
});

test('binary runtime or missing entry is silently skipped', async () => {
	const {base, modules} = await setup([
		{name: 'a', source: ok('a'), runtime: 'binary'},
		{name: 'b', source: ok('b'), entry: null},
	]);
	const {commands, logs} = await load(modules, base);
	assert.deepEqual(commands, []);
	assert.deepEqual(logs, []);
});

test('core is never imported', async () => {
	const {base, modules} = await setup([{name: 'core', source: ok('c')}]);
	let called = false;
	const {commands, logs} = await load(modules, base, {
		importer: async () => {
			called = true;
			return {};
		},
	});
	assert.equal(called, false);
	assert.deepEqual(commands, []);
	assert.deepEqual(logs, []);
});

test('a plugin that never resolves times out', async () => {
	const {base, modules} = await setup([{name: 'a', source: `export default () => new Promise(() => {});`}]);
	const {commands, logs} = await load(modules, base, {timeoutMs: 20});
	assert.deepEqual(commands, []);
	assert.match(logs[0] ?? '', /plugin "a" skipped: timed out/);
});

test('log lines carry only the name and message, no stack', async () => {
	const {base, modules} = await setup([{name: 'a', source: `export default () => { throw new Error('boom'); };`}]);
	const {logs} = await load(modules, base);
	assert.deepEqual(logs, ['plugin "a" skipped: boom']);
	assert.ok(!logs[0]?.includes(' at '));
});

function spyLogger() {
	const recs: {scope: string; level: string; msg: string; fields?: Record<string, unknown>}[] = [];
	const make = (scope: string): Logger => {
		const at = (level: string) => (msg: string, fields?: Record<string, unknown>) =>
			void recs.push({scope, level, msg, fields});
		return {error: at('error'), warn: at('warn'), info: at('info'), debug: at('debug'), child: s => make(s), addRedactor() {}};
	};
	return {logger: make('root'), recs};
}

test('host.log is a child logger named after the module', async () => {
	const probe = `export default host => { host.log.info('hi'); return [{name: 'a-cmd', description: '', run() {}}]; };`;
	const {base, modules} = await setup([{name: 'a', source: probe}]);
	const {logger, recs} = spyLogger();
	await load(modules, base, {logger});
	assert.ok(recs.some(r => r.scope === 'a' && r.msg === 'hi'));
});

test('loaded and skipped plugins are logged, console text unchanged', async () => {
	const {base, modules} = await setup([
		{name: 'a', source: ok('a-cmd')},
		{name: 'b', source: `export default () => { throw new Error('boom'); };`},
	]);
	const {logger, recs} = spyLogger();
	const {logs} = await load(modules, base, {logger});
	assert.deepEqual(logs, ['plugin "b" skipped: boom']);
	const loaded = recs.find(r => r.msg === 'plugin loaded');
	assert.equal(loaded?.level, 'debug');
	assert.deepEqual(loaded?.fields?.commands, ['a-cmd']);
	const skipped = recs.find(r => r.msg === 'plugin skipped');
	assert.equal(skipped?.level, 'warn');
	assert.equal(skipped?.fields?.module, 'b');
	assert.equal((skipped?.fields?.err as Error).message, 'boom');
});

test('an old-style plugin that ignores log still loads without a logger option', async () => {
	const {base, modules} = await setup([{name: 'a', source: `export default ({dataDir}) => [{name: 'old', description: '', run() {}}];`}]);
	const {commands} = await load(modules, base);
	assert.deepEqual(names(commands), ['old']);
});

const probeHost = (name: string) => `export default host => [{name: '${name}', description: '', run() {}, host}];`;
const storeSource = (label: string) => `export default host => {
	const op = name => async (...args) => { globalThis.__credCalls.push({store: '${label}', op: name, caller: args.at(-1)}); return name === 'read' ? '${label}' : []; };
	host.registerCredentialProvider({grants: op('grants'), list: op('list'), read: op('read'), write: op('write'), create: op('create'), remove: op('remove')});
	return [];
};`;

test('each plugin gets a credentials handle bound to its own name and declaration; the first provider wins', async () => {
	const calls: {store: string; op: string; caller: unknown}[] = [];
	(globalThis as {__credCalls?: unknown}).__credCalls = calls;
	const {base, modules} = await setup([
		{name: 'account', source: storeSource('account')},
		{name: 'alpha', source: probeHost('alpha-cmd'), credentials: {github: 'read'}},
		{name: 'beta', source: probeHost('beta-cmd')},
		{name: 'zeta', source: storeSource('zeta')},
	]);
	const {logger, recs} = spyLogger();
	const {commands} = await load(modules, base, {logger, credentials: createCredentialBroker()});
	type Probe = {host: PluginHost};
	const hostOf = (name: string) => (commands.find(c => c.name === name) as unknown as Probe).host;
	assert.equal(hostOf('alpha-cmd').credentials?.available(), true);
	assert.equal(await hostOf('alpha-cmd').credentials?.read('x', 'token'), 'account');
	await hostOf('beta-cmd').credentials?.list();
	assert.deepEqual(calls, [
		{store: 'account', op: 'read', caller: {module: 'alpha', declared: {github: 'read'}}},
		{store: 'account', op: 'list', caller: {module: 'beta', declared: {}}},
	]);
	const ignored = recs.find(r => r.msg === 'credential provider ignored');
	assert.equal(ignored?.level, 'warn');
	assert.deepEqual(ignored?.fields, {module: 'zeta'});
	delete (globalThis as {__credCalls?: unknown}).__credCalls;
});

test('without a broker plugins get no credentials fields', async () => {
	const {base, modules} = await setup([{name: 'a', source: probeHost('a-cmd')}]);
	const {commands} = await load(modules, base);
	const host = (commands[0] as unknown as {host: PluginHost}).host;
	assert.equal('credentials' in host, false);
	assert.equal('registerCredentialProvider' in host, false);
});

test('only the module named rules gets registerRulesProvider, and its provider fills the slot', async () => {
	const {base, modules} = await setup([
		{name: 'rules', source: probeHost('rules-cmd')},
		{name: 'other', source: probeHost('other-cmd')},
	]);
	const slot = createRulesSlot();
	const layout = {modules: [{name: 'a', codeDir: '/c', dataDir: '/d'}]};
	const {commands} = await load(modules, base, {rules: {slot, layout: async () => layout}});
	const hostOf = (name: string) => (commands.find(c => c.name === name) as unknown as {host: PluginHost}).host;
	assert.equal('registerRulesProvider' in hostOf('other-cmd'), false);
	const provider = {exportFilter: async () => undefined};
	const access = hostOf('rules-cmd').registerRulesProvider?.(provider);
	assert.equal(slot.current(), provider);
	assert.deepEqual(await access?.layout(), layout);
});

test('without a rules option no plugin gets registerRulesProvider', async () => {
	const {base, modules} = await setup([{name: 'rules', source: probeHost('rules-cmd')}]);
	const {commands} = await load(modules, base);
	assert.equal('registerRulesProvider' in (commands[0] as unknown as {host: PluginHost}).host, false);
});

test('a second registration from the rules module is ignored and logged', async () => {
	const {base, modules} = await setup([{name: 'rules', source: probeHost('rules-cmd')}]);
	const {logger, recs} = spyLogger();
	const slot = createRulesSlot();
	const {commands} = await load(modules, base, {logger, rules: {slot, layout: async () => ({modules: []})}});
	const host = (commands[0] as unknown as {host: PluginHost}).host;
	const first = {exportFilter: async () => undefined};
	host.registerRulesProvider?.(first);
	host.registerRulesProvider?.({exportFilter: async () => undefined});
	assert.equal(slot.current(), first);
	assert.deepEqual(recs.find(r => r.msg === 'rules provider ignored')?.fields, {module: 'rules'});
});

test('a plugin gets the host server as its own module view', async () => {
	const {createHostServer} = await import('../../src/server/server.js');
	const {readServerConfig} = await import('../../src/server/config.js');
	const noop: Logger = {error() {}, warn() {}, info() {}, debug() {}, addRedactor() {}, child: () => noop};
	const server = createHostServer({config: readServerConfig({}), log: noop});
	const probe = `export default host => { host.server.registerUpgrade('/a', () => {}); let refused = ''; try { host.server.registerUpgrade('/b', () => {}); } catch (e) { refused = e.message; } return [{name: 'a-cmd', description: refused, run() {}}]; };`;
	const {base, modules} = await setup([{name: 'a', source: probe}]);
	const {commands} = await load(modules, base, {server});
	assert.deepEqual(server.upgradePaths(), ['/a']);
	assert.match(commands[0]?.description ?? '', /Invalid upgrade path for a/);
});

test('dispose runs the module\'s own disposers last first, then drops what it registered with the host', async () => {
	const {createHostServer} = await import('../../src/server/server.js');
	const {readServerConfig} = await import('../../src/server/config.js');
	const {loadPluginSet} = await import('../../src/pm/plugins.js');
	const noop: Logger = {error() {}, warn() {}, info() {}, debug() {}, addRedactor() {}, child: () => noop};
	const server = createHostServer({config: readServerConfig({}), log: noop});
	const broker = createCredentialBroker();
	const slot = createRulesSlot();
	const registered = new Map<string, unknown>();
	const ui = {register: (m: string, c: unknown) => void registered.set(m, c), unregister: (m: string) => void registered.delete(m)};
	const source = `
		export const order = [];
		export default host => {
			host.events.on('t', () => order.push('event'));
			host.server.registerUpgrade('/rules', () => {});
			host.registerRulesProvider({exportFilter: async () => undefined});
			host.registerCredentialProvider(Object.fromEntries(['grants', 'list', 'read', 'write', 'create', 'remove'].map(k => [k, async () => []])));
			host.registerUi({ping: () => 'pong'});
			host.onDispose(() => order.push('first'));
			host.onDispose(async () => order.push('second'));
			return [{name: 'rules-cmd', description: '', run() {}}];
		};`;
	const {base, modules} = await setup([{name: 'rules', source}]);
	const events = createEventBus();
	const [p] = await loadPluginSet({
		modules,
		host: {commands: []},
		events,
		dataDirFor: async name => path.join(base, 'data', name),
		log: () => {},
		server,
		credentials: broker,
		rules: {slot, layout: async () => ({modules: []})},
		ui,
	});
	const mod = (await import(path.join(modules[0]!.dir, 'index.mjs'))) as {order: string[]};
	events.emit('t', 0);
	assert.deepEqual(server.upgradePaths(), ['/rules']);
	assert.ok(slot.current());
	assert.equal(broker.handleFor('x', {}).available(), true);
	assert.equal(registered.has('rules'), true);
	assert.deepEqual(await p!.dispose(), []);
	events.emit('t', 0);
	assert.deepEqual(mod.order, ['event', 'second', 'first']);
	assert.deepEqual(server.upgradePaths(), []);
	assert.equal(slot.current(), undefined);
	assert.equal(broker.handleFor('x', {}).available(), false);
	assert.equal(registered.has('rules'), false);
});

test('a failing disposer is reported and the rest still run', async () => {
	const {loadPluginSet} = await import('../../src/pm/plugins.js');
	const source = `export const order = []; export default host => { host.onDispose(() => order.push('ok')); host.onDispose(() => { throw new Error('stuck'); }); return []; };`;
	const {base, modules} = await setup([{name: 'a', source}]);
	const [p] = await loadPluginSet({modules, host: {commands: []}, events: createEventBus(), dataDirFor: async n => path.join(base, n), log: () => {}});
	assert.deepEqual(await p!.dispose(), ['stuck']);
	const mod = (await import(path.join(modules[0]!.dir, 'index.mjs'))) as {order: string[]};
	assert.deepEqual(mod.order, ['ok']);
});

test('a plugin refused after it registered has its registrations undone', async () => {
	const broker = createCredentialBroker();
	const source = `export default host => { host.registerCredentialProvider(Object.fromEntries(['grants', 'list', 'read', 'write', 'create', 'remove'].map(k => [k, async () => []]))); return [{name: 'mod', description: '', run() {}}]; };`;
	const {base, modules} = await setup([{name: 'a', source}]);
	const {commands, logs} = await load(modules, base, {credentials: broker});
	assert.deepEqual(commands, []);
	assert.match(logs[0] ?? '', /command "mod" is already defined/);
	assert.equal(broker.handleFor('x', {}).available(), false);
});
