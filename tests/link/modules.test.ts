import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {createModulesChannel, type UiModuleInfo} from '../../src/link/channels/modules.js';
import {LinkSession, ProtocolError, type Message} from '../../src/link/session.js';
import {bundleUi, KIT, TEXT} from '../../src/link/ui-bundle.js';

const noopLog = {debug() {}, info() {}, warn() {}, error() {}, child: () => noopLog} as never;
const root = mkdtempSync(path.join(tmpdir(), 'yena-ui-'));
after(() => rmSync(root, {recursive: true, force: true}));

const put = (rel: string, text: string): void => {
	mkdirSync(path.dirname(path.join(root, rel)), {recursive: true});
	writeFileSync(path.join(root, rel), text);
};

put('core/src/kit/ui.ts', 'export const TextField = () => null;\n');
put('core/src/kit/text.ts', 'export const cellWidth = () => 1;\n');
put('core/src/secret.ts', 'export const x = 1;\n');
put('task/src/ui/kit.ts', "export {TextField} from '../../../core/src/kit/ui.js';\n");
put('task/src/ui/form.tsx', "import {Text} from 'ink';\nimport {TextField} from './kit.js';\nimport {cellWidth} from '../../../core/src/kit/text.js';\nimport type {Logger} from '../../../../src/api.js';\nexport const form = ({props}: {props: {title: string}}) => <Text>{props.title}{String(TextField)}{cellWidth()}</Text>;\n");
put('task/src/ui/app.ts', "import {form} from './form.js';\nexport default {views: {form}};\n");
put('bad/src/ui/app.ts', "import {readFileSync} from 'node:fs';\nexport default {views: {x: () => readFileSync}};\n");
put('worse/src/ui/app.ts', "import {x} from '../../../core/src/secret.js';\nexport default {views: {x: () => x}};\n");

const tick = () => new Promise(r => setTimeout(r, 30));

function fakeSession(device = 'laptop') {
	const sent: Message[] = [];
	const s = new LinkSession(device, {version: '0', log: noopLog, now: Date.now, handlerFor: () => undefined});
	s.send = (m: Message) => void sent.push(m);
	return {s, sent};
}

test('a module\'s ui bundles its own files; react, ink and core\'s kit stay for the app; node and other files are refused', async () => {
	const b = await bundleUi(path.join(root, 'task'), 'src/ui/app.ts');
	assert.match(b.code, /require\("ink"\)/);
	assert.match(b.code, /require\("react\/jsx-runtime"\)/);
	assert.ok(b.code.includes(`require("${KIT}")`));
	assert.ok(b.code.includes(`require("${TEXT}")`));
	assert.ok(!b.code.includes('TextField = () => null'), 'the kit is not copied in');
	assert.equal(b.sha256, createHash('sha256').update(b.code).digest('hex'));
	assert.equal(b.size, Buffer.byteLength(b.code));
	// A file the user changed goes in from where they keep it, with the module's own imports.
	put('../changed.ts', "export {TextField} from '../../../core/src/kit/ui.js';\nexport const mine = 'changed by the user';\nconsole.log(mine);\n");
	const own = path.resolve(root, '../changed.ts');
	const c = await bundleUi(path.join(root, 'task'), 'src/ui/app.ts', undefined, f => (f.endsWith('src/ui/kit.ts') ? own : f));
	assert.match(c.code, /changed by the user/);
	assert.ok(c.inputs!.includes(own));
	await assert.rejects(bundleUi(path.join(root, 'bad'), 'src/ui/app.ts'), /run in the yena app/);
	await assert.rejects(bundleUi(path.join(root, 'worse'), 'src/ui/app.ts'), /import their own files, react, ink and core's kits/);
});

test('the modules list carries each ui\'s hash; a bundle comes in pieces with its hash; a stale hash is not found', async () => {
	const mods: UiModuleInfo[] = [
		{name: 'task', version: '1.0.0', dir: path.join(root, 'task'), ui: 'src/ui/app.ts'},
		{name: 'plain', version: '2.0.0', dir: path.join(root, 'plain')},
		{name: 'bad', version: '0.1.0', dir: path.join(root, 'bad'), ui: 'src/ui/app.ts'},
	];
	const ch = createModulesChannel({modules: async () => mods, log: noopLog});
	const {s, sent} = fakeSession();
	ch.handlers.modules!({t: 'modules', id: 'm1'}, s);
	for (let i = 0; i < 100 && sent.length === 0; i++) await tick();
	const listed = sent[0] as unknown as {modules: {name: string; ui?: {sha256: string; size: number}; uiError?: string}[]};
	assert.equal(listed.modules.length, 3);
	assert.deepEqual(listed.modules[1], {name: 'plain', version: '2.0.0'});
	assert.match(String(listed.modules[2]?.uiError), /run in the yena app/);
	const ui = listed.modules[0]!.ui!;
	ch.handlers.bundle!({t: 'bundle', id: 'b1', name: 'task', sha256: ui.sha256}, s);
	await tick();
	const data = sent.filter(m => m.t === 'data');
	assert.equal(data.at(-1)?.last, true);
	const code = Buffer.concat(data.map(m => Buffer.from(String(m.b64), 'base64'))).toString();
	assert.equal(createHash('sha256').update(code).digest('hex'), ui.sha256);
	assert.deepEqual(sent.at(-1), {t: 'bundle.done', id: 'b1', size: ui.size, sha256: ui.sha256});
	ch.handlers.bundle!({t: 'bundle', id: 'b2', name: 'task', sha256: '0'.repeat(64)}, s);
	await tick();
	assert.equal(sent.at(-1)?.code, 'not_found');
	assert.throws(() => ch.handlers.bundle!({t: 'bundle', id: 'b3', name: '../x', sha256: ui.sha256}, s), ProtocolError);
});

test('a view\'s call reaches the module that registered it; unknown calls, errors and large answers come back as errors', async () => {
	const ch = createModulesChannel({modules: async () => [], log: noopLog});
	let got: unknown;
	ch.register('task', {
		save: async arg => ((got = arg), {saved: true}),
		boom: () => {
			throw new Error('no such project');
		},
		huge: () => 'x'.repeat(60 * 1024),
	});
	const {s, sent} = fakeSession();
	ch.handlers.call!({t: 'call', id: 'c1', module: 'task', op: 'save', arg: {name: 'a'}}, s);
	ch.handlers.call!({t: 'call', id: 'c2', module: 'task', op: 'boom'}, s);
	ch.handlers.call!({t: 'call', id: 'c3', module: 'task', op: 'huge'}, s);
	ch.handlers.call!({t: 'call', id: 'c4', module: 'task', op: 'toString'}, s);
	ch.handlers.call!({t: 'call', id: 'c5', module: 'other', op: 'save'}, s);
	await tick();
	const by = (id: string) => sent.find(m => m.id === id);
	assert.deepEqual(got, {name: 'a'});
	assert.deepEqual(by('c1'), {t: 'call.result', id: 'c1', ok: true, value: {saved: true}});
	assert.deepEqual(by('c2'), {t: 'call.result', id: 'c2', ok: false, error: 'no such project'});
	assert.match(String(by('c3')?.error), /over 49152 bytes/);
	assert.match(String(by('c4')?.error), /has no call "toString"/);
	assert.match(String(by('c5')?.error), /module "other" has no call/);
	assert.throws(() => ch.handlers.call!({t: 'call', id: 'c6', module: 'task', op: 'save', extra: 1}, s), ProtocolError);
});

test('a bundle is built again only when a file that went into it changed; modules build side by side', async () => {
	put('note/src/ui/view.ts', "export const view = () => 'one';\n");
	put('note/src/ui/app.ts', "import {view} from './view.js';\nexport default {views: {view}};\n");
	put('memo/src/ui/app.ts', "export default {views: {memo: () => 'memo'}};\n");
	let builds = 0;
	let running = 0;
	let most = 0;
	const counted = async (dir: string, entry: string) => {
		builds++;
		most = Math.max(most, ++running);
		try {
			return await bundleUi(dir, entry);
		} finally {
			running--;
		}
	};
	const mods: UiModuleInfo[] = [
		{name: 'note', version: '1.0.0', dir: path.join(root, 'note'), ui: 'src/ui/app.ts'},
		{name: 'memo', version: '1.0.0', dir: path.join(root, 'memo'), ui: 'src/ui/app.ts'},
	];
	const ch = createModulesChannel({modules: async () => mods, log: noopLog, bundle: counted});
	const {s, sent} = fakeSession();
	const list = async (id: string) => {
		ch.handlers.modules!({t: 'modules', id}, s);
		for (let i = 0; i < 200 && !sent.some(m => m.id === id); i++) await tick();
		return (sent.find(m => m.id === id) as unknown as {modules: {name: string; ui: {sha256: string}}[]}).modules;
	};
	const first = await list('l1');
	assert.equal(builds, 2);
	assert.equal(most, 2, 'both modules build at once');
	const second = await list('l2');
	assert.equal(builds, 2, 'nothing changed: nothing is built');
	assert.deepEqual(second, first);
	await new Promise(r => setTimeout(r, 20));
	put('note/src/ui/view.ts', "export const view = () => 'two';\n");
	const third = await list('l3');
	assert.equal(builds, 3, 'only the changed module is built again');
	assert.notEqual(third[0]!.ui.sha256, first[0]!.ui.sha256);
	assert.equal(third[1]!.ui.sha256, first[1]!.ui.sha256);
	ch.handlers.bundle!({t: 'bundle', id: 'b1', name: 'note', sha256: third[0]!.ui.sha256}, s);
	for (let i = 0; i < 100 && !sent.some(m => m.id === 'b1' && m.t === 'bundle.done'); i++) await tick();
	assert.equal(builds, 3, 'the bundle sent is the one kept');
});
