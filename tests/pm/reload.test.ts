import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {Command, Logger} from '../../src/api.js';
import {createEventBus} from '../../src/events.js';
import type {Manifest} from '../../src/pm/manifest.js';
import {createReloadState, importOrder, withDependents, withGeneration, type ModuleMap} from '../../src/pm/module-hooks.js';
import {loadPluginSet, type LoadPluginsOptions} from '../../src/pm/plugins.js';
import {createReloader, parseReloadArgs, type Reloaded, withReload} from '../../src/pm/reload.js';

const noop: Logger = {error() {}, warn() {}, info() {}, debug() {}, addRedactor() {}, child: () => noop};

test('a reloaded module\'s files get its generation; other modules, the host and node_modules do not', () => {
	const map: ModuleMap = {roots: ['/m'], winners: new Map([['a', '/m/a'], ['b', '/m/b']]), hostRoot: '/h'};
	const state = createReloadState();
	state.generations.set('a', 2);
	const tag = (url: string, parent?: string) => withGeneration({url, shortCircuit: true}, parent, map, state).url;
	assert.equal(tag('file:///m/a/src/x.ts', 'file:///m/a/src/index.ts'), 'file:///m/a/src/x.ts?yena-gen=2');
	assert.equal(tag('file:///m/a/src/x.ts?q=1'), 'file:///m/a/src/x.ts?q=1&yena-gen=2');
	assert.equal(tag('file:///m/b/src/x.ts', 'file:///m/a/src/index.ts'), 'file:///m/b/src/x.ts');
	assert.equal(tag('file:///m/a/node_modules/z/index.js'), 'file:///m/a/node_modules/z/index.js');
	assert.equal(tag('file:///h/src/api.ts', 'file:///m/a/src/index.ts'), 'file:///h/src/api.ts');
	assert.equal(tag('node:fs', 'file:///m/a/src/index.ts'), 'node:fs');
	// The import from a into b is recorded; one inside a module is not.
	assert.deepEqual([...(state.imports.get('a') ?? [])], ['b']);
	assert.equal(state.imports.has('b'), false);
});

test('a reload takes along the modules that import a reloaded one, and orders them after it', () => {
	const state = createReloadState();
	state.imports.set('claude', new Set(['chat', 'core']));
	state.imports.set('pin', new Set(['chat', 'web']));
	state.imports.set('chat', new Set(['core']));
	assert.deepEqual([...withDependents(['chat'], state)].sort(), ['chat', 'claude', 'pin']);
	assert.deepEqual([...withDependents(['web'], state)].sort(), ['pin', 'web']);
	assert.equal(withDependents(['core'], state).has('chat'), true);
	assert.deepEqual(importOrder(['pin', 'claude', 'chat', 'web'], state), ['chat', 'web', 'pin', 'claude']);
});

test('mod reload takes names; none reloads every module', () => {
	assert.deepEqual(parseReloadArgs(['a', 'b', 'a']), {all: false, names: ['a', 'b']});
	assert.deepEqual(parseReloadArgs([]), {all: true});
	assert.throws(() => parseReloadArgs(['--x']), /Unknown option/);
});

async function setup(sources: Record<string, string>) {
	const base = await realpath(await mkdtemp(path.join(tmpdir(), 'yena-reload-')));
	const modules: {dir: string; manifest: Manifest}[] = [];
	for (const [name, source] of Object.entries(sources)) {
		const dir = path.join(base, name);
		await mkdir(dir, {recursive: true});
		await writeFile(path.join(dir, 'index.mjs'), source);
		modules.push({dir, manifest: {name, version: '1.0.0', runtime: 'node', entry: 'index.mjs'} as unknown as Manifest});
	}
	return {base, modules};
}

/** A reloader over real plugin files, with an importer that sees each generation as a new URL. */
async function harness(sources: Record<string, string>, opts: {core?: string[]} = {}) {
	const {base, modules} = await setup(sources);
	const state = createReloadState();
	for (const name of opts.core ?? []) state.imports.set('core', new Set([name]));
	const options: LoadPluginsOptions = {
		modules,
		host: {commands: [{name: 'mod', description: '', run() {}}]},
		events: createEventBus(),
		dataDirFor: async name => path.join(base, 'data', name),
		log: () => {},
		importer: url => {
			const name = path.basename(path.dirname(new URL(url).pathname));
			return import(`${url}?gen=${state.generations.get(name) ?? 0}`);
		},
	};
	const plugins = await loadPluginSet(options);
	const swaps: {removed: string[]; added: string[]}[] = [];
	const told: Reloaded[] = [];
	let current = modules;
	const reload = createReloader({
		options,
		plugins,
		hostCommands: options.host.commands,
		resolve: async () => current,
		bump: names => {
			for (const n of names) state.generations.set(n, (state.generations.get(n) ?? 0) + 1);
		},
		state: () => state,
		swap: () => async (removed, added) => void swaps.push({removed: removed.map(c => c.name), added: added.map(c => c.name)}),
		onReloaded: done => void told.push(done),
		log: noop,
	});
	const lines: string[] = [];
	const run = (...args: string[]) => reload(args, line => lines.push(line));
	return {base, modules, plugins, swaps, told, lines, run, state, setModules: (m: typeof modules) => void (current = m)};
}

const counting = (name: string) => `
	globalThis.__loads ??= {};
	globalThis.__disposed ??= [];
	globalThis.__loads['${name}'] = (globalThis.__loads['${name}'] ?? 0) + 1;
	export default host => {
		host.onDispose(() => globalThis.__disposed.push('${name}'));
		return [{name: '${name}-cmd', description: String(globalThis.__loads['${name}']), run() {}}];
	};`;

test('mod reload disposes the named modules, loads them again and swaps their commands', async () => {
	const h = await harness({ra: counting('ra'), rb: counting('rb')});
	const g = globalThis as unknown as {__loads: Record<string, number>; __disposed: string[]};
	g.__disposed.length = 0;
	await h.run('ra');
	assert.deepEqual(g.__disposed, ['ra']);
	assert.equal(g.__loads['ra'], 2);
	assert.equal(g.__loads['rb'], 1);
	assert.deepEqual(h.swaps, [{removed: ['ra-cmd'], added: []}, {removed: [], added: ['ra-cmd']}]);
	assert.deepEqual(h.plugins.map(p => p.name), ['ra', 'rb']);
	assert.equal(h.plugins[0]!.commands[0]!.description, '2');
	assert.deepEqual(h.lines, ['Reloaded ra 1.0.0']);
	assert.deepEqual(h.told, [{loaded: ['ra 1.0.0'], failed: []}], 'the chat hears of it once the new commands are in');
});

test('mod reload with no names reloads every module, and one that imports a reloaded module goes along', async () => {
	const h = await harness({ga: counting('ga'), gb: counting('gb')});
	h.state.imports.set('gb', new Set(['ga']));
	await h.run('ga');
	assert.deepEqual(h.swaps[1], {removed: [], added: ['ga-cmd', 'gb-cmd']});
	assert.deepEqual(h.lines, ['Reloaded ga 1.0.0, gb 1.0.0', 'Went along: gb (they import a reloaded module)']);
	h.lines.length = 0;
	await h.run();
	assert.deepEqual(h.lines, ['Reloaded ga 1.0.0, gb 1.0.0']);
});

test('mod reload refuses core, unknown modules and modules core imports', async () => {
	const h = await harness({xa: counting('xa'), xb: counting('xb')}, {core: ['xb']});
	await assert.rejects(h.run('core'), /core is the console itself/);
	await assert.rejects(h.run('nope'), /No such module with a plugin: nope/);
	await assert.rejects(h.run('xb'), /core uses xb/);
	assert.deepEqual(h.swaps, []);
});

test('a module that fails to load again is reported and stays out; a removed one is stopped', async () => {
	const h = await harness({fa: counting('fa'), fb: counting('fb')});
	await writeFile(path.join(h.modules[0]!.dir, 'index.mjs'), 'export default () => { throw new Error("broken"); };');
	await assert.rejects(h.run('fa'), /fa did not load/);
	assert.match(h.lines[0] ?? '', /Error: fa did not load: broken/);
	assert.deepEqual(h.plugins.map(p => p.name), ['fb']);
	assert.deepEqual(h.told, [{loaded: [], failed: [{name: 'fa', reason: 'broken'}]}]);
	h.lines.length = 0;
	h.setModules([]);
	await h.run('fb');
	assert.deepEqual(h.plugins, []);
	assert.deepEqual(h.lines, ['Stopped: fb (no longer installed)']);
});

test('withReload adds the subcommand and sends reload lines to the reloader', async () => {
	const seen: string[][] = [];
	const base: Command = {name: 'mod', description: '', subcommands: [{name: 'install', usage: '', description: ''}, {name: 'list', usage: '', description: ''}], run: () => void seen.push(['base'])};
	const cmd = withReload(base, async args => void seen.push([...args]));
	assert.deepEqual(cmd.subcommands?.map(s => s.name), ['install', 'reload', 'list']);
	await cmd.run(['reload', 'a', 'b'], {print() {}, clear() {}, exit() {}});
	await cmd.run(['reload', '--help'], {print() {}, clear() {}, exit() {}});
	assert.deepEqual(seen, [['a', 'b'], ['base']]);
});

test('changed modules: the installer names one that is gone or has no plugin, and core or what it imports asks for a restart', async () => {
	const h = await harness({ca: counting('ca'), cb: counting('cb')}, {core: ['cb']});
	await h.run('--changed', 'ca', 'library');
	assert.deepEqual(h.lines, ['Reloaded ca 1.0.0']);
	for (const name of ['core', 'cb']) await assert.rejects(h.run('--changed', name), {kind: 'restart'});
	await writeFile(path.join(h.modules[0]!.dir, 'index.mjs'), 'export default () => { throw new Error("broken"); };');
	await assert.rejects(h.run('--changed', 'ca'), /ca did not load: broken/);
});
