import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdir, mkdtemp, realpath, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const repo = path.resolve(import.meta.dirname, '..');
const HEADLESS = `export default async (yena, req) => {
	for (const name of req.args) await yena.commands.find(c => c.name === name).run([], {print: l => console.log(l)});
};`;

async function files(dir: string, entries: Record<string, string>) {
	for (const [rel, text] of Object.entries(entries)) {
		await mkdir(path.dirname(path.join(dir, rel)), {recursive: true});
		await writeFile(path.join(dir, rel), text);
	}
}
const command = (name: string, from: string) => `import {word} from '${from}';
export default () => [{name: '${name}', run: async (_args: string[], ctx: {print(line: string): void}) => ctx.print('${name}: ' + word)}];
`;

/** A home with module `b`, whose word `a` (loaded first) and `c` (after it) use too, and the user's changes to `b`. */
async function run(changes: Record<string, string>, ...args: string[]) {
	const home = await realpath(await mkdtemp(path.join(tmpdir(), 'yena-cli-changes-')));
	const data = await realpath(await mkdtemp(path.join(tmpdir(), 'yena-cli-changes-data-')));
	const manifest = (name: string, extra: object = {}) => JSON.stringify({name, version: '1.0.0', runtime: 'node', entry: 'src/index.ts', ...extra});
	const pkg = {'package.json': '{"type": "module"}'};
	const word = "import {base} from './base.js';\nexport const word: string = base;\n";
	await files(path.join(home, 'modules'), {
		'core/yena.json': manifest('core', {headless: 'headless.mjs'}),
		'core/src/index.ts': 'export default () => {};',
		'core/headless.mjs': HEADLESS,
		...Object.fromEntries(['a', 'b', 'c'].flatMap(n => [[`${n}/yena.json`, manifest(n)], [`${n}/package.json`, pkg['package.json']]])),
		'a/src/index.ts': command('a', '../../b/src/word.js'),
		'b/src/index.ts': command('b', './word.js'),
		'b/src/word.ts': word,
		'b/src/base.ts': "export const base = 'own';\n",
		'c/src/index.ts': command('c', '../../b/src/word.js'),
	});
	const about = {'changes.json': '{"module": "b", "madeFor": "1.0.0"}', ...pkg};
	const base = Object.fromEntries(Object.keys(changes).filter(f => f.startsWith('files/')).map(f => [f.replace('files/', 'base/'), word]));
	await files(path.join(data, 'host/changes/b'), {...about, ...base, ...changes});
	const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(repo, 'src/cli.ts'), '--run', ...args], {
		cwd: repo,
		env: {...process.env, YENA_HOME: home, YENA_DATA: data},
		encoding: 'utf8',
	});
	return {status: r.status, out: r.stdout.trim().split('\n'), err: r.stderr};
}

test('a replaced file is the one every module gets, and its own imports are the module\'s', async () => {
	const {out, err} = await run({'files/src/word.ts': "import {base} from './base.js';\nexport const word: string = 'changed ' + base;\n"}, 'a', 'b', 'c');
	assert.deepEqual(out, ['a: changed own', 'b: changed own', 'c: changed own'], err);
});

test('a replaced file that does not load is left out for every module, also for one loaded before', async () => {
	const {out, err} = await run({'files/src/word.ts': "import './base.js';\nexport const word: string = 'changed';\nif (word) throw new Error('boom');\n"}, 'a', 'b', 'c');
	assert.deepEqual(out, ['a: own', 'b: own', 'c: own'], err);
});

test('an extension wraps the commands and reaches the module\'s files; one that fails leaves them as they are', async () => {
	const extend = (body: string) => `export default async (commands, host) => {
	const {base} = await host.load('src/base.ts');
	${body}
	return [...commands, {name: 'more', run: async (_args, ctx) => ctx.print('more: ' + base)}];
};
`;
	const good = await run({'extend.ts': extend('')}, 'b', 'more');
	assert.deepEqual(good.out, ['b: own', 'more: own'], good.err);
	const bad = await run({'extend.ts': extend("throw new Error('boom');")}, 'b');
	assert.deepEqual(bad.out, ['b: own'], bad.err);
});
