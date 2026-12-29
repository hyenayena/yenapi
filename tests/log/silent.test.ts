import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {silentPlaces} from '../../src/log/silent.js';

const root = path.resolve(import.meta.dirname, '../..');

const silentIn = (dir: string): string[] =>
	(readdirSync(path.join(root, dir), {recursive: true}) as string[])
		.filter(f => /\.tsx?$/.test(f))
		.flatMap(f => silentPlaces(readFileSync(path.join(root, dir, f), 'utf8')).map(p => `${dir}/${f}:${p.line} ${p.code}`));

test('no place in the host drops a failure without a log record or a reason', () => {
	assert.deepEqual(silentIn('src'), [], 'log it (noted in src/log/noted.ts), or say why not in a comment that starts with "quiet:"');
});

test('silent places are found, and those with a reason or a record are not', () => {
	const lines = (code: string) => silentPlaces(code).map(p => p.line);
	assert.deepEqual(lines('try {\n\ta();\n} catch {}'), [3]);
	assert.deepEqual(lines('try {\n\ta();\n} catch {\n\t// ignore\n}'), [3]);
	assert.deepEqual(lines("await a().catch(() => undefined);\nsocket.on('error', () => {});"), [1, 2]);
	assert.deepEqual(lines('try {\n\ta();\n} catch {\n\t// quiet: gone already\n}'), []);
	assert.deepEqual(lines('// quiet: gone already\nawait a().catch(() => {});'), []);
	assert.deepEqual(lines("await a().catch(noted('a', undefined));\ntry {} catch (err) {\n\tlog.warn('b', {err});\n}"), []);
});
