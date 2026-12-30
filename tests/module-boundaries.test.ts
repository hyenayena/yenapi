import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import {boundaryProblems} from '../src/pm/boundaries.js';

function checkModules(root: string): string[] {
	const dir = path.join(root, 'modules');
	const names = existsSync(dir) ? readdirSync(dir).filter(n => existsSync(path.join(dir, n, 'yena.json'))) : [];
	return boundaryProblems({hostRoot: root, modules: new Map(names.map(n => [n, path.join(dir, n)]))}).map(p => p.text);
}

describe('module boundaries', () => {
	const tmp = mkdtempSync(path.join(tmpdir(), 'yena-boundaries-'));
	after(() => rmSync(tmp, {recursive: true, force: true}));
	const make = (files: Record<string, string>): string => {
		const dir = mkdtempSync(path.join(tmp, 'r-'));
		writeFileSync(path.join(mkdir(dir, 'src'), 'api.ts'), 'export type X = 1;\n');
		for (const [p, text] of Object.entries(files)) {
			mkdirSync(path.dirname(path.join(dir, p)), {recursive: true});
			writeFileSync(path.join(dir, p), text);
		}
		return dir;
	};
	const mkdir = (a: string, b: string): string => {
		mkdirSync(path.join(a, b), {recursive: true});
		return path.join(a, b);
	};
	const manifest = (deps: string[] = [], optional: string[] = []) =>
		JSON.stringify({
			name: 'x',
			version: '0.0.0',
			dependencies: Object.fromEntries([...deps.map(d => [d, {source: d, version: '^0.0.0'}]), ...optional.map(d => [d, {source: d, version: '^0.0.0', optional: true}])]),
		});

	it('accept adapters into public entries, host types and optional URL imports', () => {
		const dir = make({
			'modules/a/yena.json': manifest(['b'], ['c']),
			'modules/a/src/index.ts': "import type {X} from '../../../src/api.js';\nimport {f} from './deps/b.js';\n",
			'modules/a/src/deps/b.ts': "export {f} from '../../../b/src/public.js';\n",
			'modules/a/src/deps/c.ts': "const u = new URL('../../../c/src/public.ts', import.meta.url);\n",
			'modules/b/yena.json': manifest(),
			'modules/b/src/public.ts': "import {g} from './inner.js';\nexport const f = g;\n",
			'modules/b/src/inner.ts': 'export const g = 1;\n',
			'modules/c/yena.json': manifest(),
			'modules/c/src/public.ts': 'export const h = 1;\n',
		});
		assert.deepEqual(checkModules(dir), []);
	});

	it('accept the host kit through src/deps/host.ts only', () => {
		const files = (at: string) => ({'src/kit.ts': 'export const k = 1;\n', 'modules/a/yena.json': manifest(), [`modules/a/src/${at}`]: `export {k} from '${'../'.repeat(at.split('/').length + 2)}src/kit.js';\n`});
		assert.deepEqual(checkModules(make(files('deps/host.ts'))), []);
		assert.match(checkModules(make(files('index.ts'))).join('\n'), /only src\/deps\/host\.ts imports the host's shared code/);
		assert.match(checkModules(make(files('deps/other.ts'))).join('\n'), /only src\/deps\/host\.ts/);
	});

	it('accept an optional dependency imported for types only, reached without an import, or in a cycle', () => {
		const dir = make({
			'modules/a/yena.json': manifest([], ['b', 'c']),
			'modules/a/src/deps/b.ts': "import type {f} from '../../../b/src/public.js';\nexport type F = typeof f;\n",
			'modules/b/yena.json': manifest([], ['a']),
			'modules/b/src/public.ts': 'export const f = 1;\n',
			'modules/c/yena.json': manifest(),
		});
		assert.deepEqual(checkModules(dir), []);
	});

	it('accept an optional dependency that is not installed, and no other missing module', () => {
		const dir = make({
			'modules/a/yena.json': manifest(['c'], ['b']),
			'modules/a/src/deps/b.ts': "const u = new URL('../../../b/src/public.ts', import.meta.url);\n",
			'modules/a/src/deps/c.ts': "export {f} from '../../../c/src/public.js';\n",
			'modules/a/src/deps/d.ts': "const u = new URL('../../../d/src/public.ts', import.meta.url);\n",
		});
		assert.deepEqual(checkModules(dir), ['a/src/deps/c.ts: ../../../c/src/public.js leaves the modules', 'a/src/deps/d.ts: ../../../d/src/public.ts leaves the modules']);
	});

	it('require a runtime-loaded dependency to be optional and an optional one not to be imported', () => {
		const dir = make({
			'modules/a/yena.json': manifest(['b', 'c'], []),
			'modules/a/src/deps/b.ts': "export {f} from '../../../b/src/public.js';\n",
			'modules/a/src/deps/c.ts': "const u = new URL('../../../c/src/public.ts', import.meta.url);\n",
			'modules/b/yena.json': manifest(),
			'modules/b/src/public.ts': 'export const f = 1;\n',
			'modules/c/yena.json': manifest(),
			'modules/c/src/public.ts': 'export const h = 1;\n',
		});
		assert.match(checkModules(dir).join('\n'), /a\/src\/deps\/c\.ts: .*c is loaded at runtime.*"optional": true/);
		const other = make({
			'modules/a/yena.json': manifest([], ['b']),
			'modules/a/src/deps/b.ts': "export {f} from '../../../b/src/public.js';\n",
			'modules/b/yena.json': manifest(),
			'modules/b/src/public.ts': 'export const f = 1;\n',
		});
		assert.match(checkModules(other).join('\n'), /a\/src\/deps\/b\.ts: .*b is imported statically.*not declare it optional/);
	});

	it('accept a UI entry src/public-ui.ts through an adapter', () => {
		const dir = make({
			'modules/a/yena.json': manifest(['b']),
			'modules/a/src/index.ts': "const ui = () => import('./deps/b-ui.js');\n",
			'modules/a/src/deps/b-ui.ts': "export {v} from '../../../b/src/public-ui.js';\n",
			'modules/a/src/deps/b.ts': "export {f} from '../../../b/src/public.js';\n",
			'modules/b/yena.json': manifest(),
			'modules/b/src/public.ts': 'export const f = 1;\n',
			'modules/b/src/public-ui.ts': "import {Box} from 'ink';\nexport const v = Box;\n",
		});
		assert.deepEqual(checkModules(dir), []);
	});

	it('find every kind of violation', () => {
		const dir = make({
			'modules/a/yena.json': manifest(['b', 'c']),
			'modules/a/src/index.ts': "import {X} from '../../../src/api.js';\nimport {g} from '../../b/src/inner.js';\nimport {h} from '../../../src/pm/run.js';\n",
			'modules/a/src/deps/b.ts': "export {f} from '../../../b/src/public.js';\n",
			'modules/a/src/deps/d.ts': "export {k} from '../../../d/src/public.js';\n",
			'modules/d/yena.json': manifest(),
			'modules/d/src/public.ts': "import {u} from './public-ui.js';\nexport const k = u;\n",
			'modules/d/src/public-ui.ts': "import React from 'react';\nexport const u = React;\n",
			'modules/a/tests/t.test.ts': "import {f} from '../../b/src/public.js';\n",
			'modules/b/yena.json': manifest(['a']),
			'modules/b/src/public.ts': "import {Box} from 'ink';\nexport const f = 1;\n",
			'modules/b/src/inner.ts': "import {x} from './deps/a.js';\nexport const g = 1;\n",
			'modules/b/src/deps/a.ts': "export {x} from '../../../a/src/public.js';\n",
			'modules/a/src/public.ts': 'export const x = 1;\n',
			'modules/c/yena.json': manifest(),
		});
		const problems = checkModules(dir).join('\n');
		for (const expected of [
			/a\/src\/index\.ts: \.\.\/\.\.\/\.\.\/src\/api\.js imports host values/,
			/a\/src\/index\.ts: \.\.\/\.\.\/b\/src\/inner\.js is not b's public entry/,
			/a\/src\/index\.ts: \.\.\/\.\.\/b\/src\/inner\.js: only adapter files/,
			/a\/src\/index\.ts: \.\.\/\.\.\/\.\.\/src\/pm\/run\.js reaches into the host/,
			/a\/src\/deps\/d\.ts: .*d is not in a's yena\.json dependencies/,
			/a\/tests\/t\.test\.ts: .*tests import their own module/,
			/a\/yena\.json: dependency c is declared but never imported/,
			/dependency cycle: a -> b -> a|dependency cycle: b -> a -> b/,
			/b\/src\/public\.ts loads ink/,
			/d\/src\/public\.ts reaches the UI entry d\/src\/public-ui\.ts/,
		]) {
			assert.match(problems, expected);
		}
	});
});
