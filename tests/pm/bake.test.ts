import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, realpath, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const home = await realpath(await mkdtemp(path.join(tmpdir(), 'yena-bake-')));
process.env.YENA_HOME = home;
delete process.env.YENA_DATA;
const {bakeModules, readImageRecord} = await import('../../src/pm/bake.js');

async function writeModule(dir: string, manifest: Record<string, unknown>) {
	await mkdir(dir, {recursive: true});
	await writeFile(path.join(dir, 'yena.json'), JSON.stringify(manifest));
}

test('local copies run their install scripts, locked modules missing from the context are fetched, the record lists both', async () => {
	await writeModule(path.join(home, 'modules', 'core'), {name: 'core', version: '1.0.0'});
	await writeModule(path.join(home, 'modules', 'rules'), {name: 'rules', version: '0.1.0'});
	await writeModule(path.join(home, 'modules', 'local'), {name: 'local', version: '0.2.0', install: 'touch installed'});
	await mkdir(path.join(home, 'modules', 'empty-repo'), {recursive: true});
	const src = path.join(home, 'src-remote');
	await writeModule(src, {name: 'remote', version: '0.3.0', install: 'touch installed'});
	await writeFile(path.join(home, 'yenapi-modules.json'), JSON.stringify({modules: {remote: {source: src, version: '0.3.0'}}}));

	const lines: string[] = [];
	const record = await bakeModules(l => void lines.push(l));
	assert.ok(existsSync(path.join(home, 'modules', 'local', 'installed')));
	assert.ok(existsSync(path.join(home, 'modules', 'remote', 'installed')));
	assert.deepEqual(
		record.modules.map(m => [m.name, m.version, m.from]),
		[['core', '1.0.0', 'local'], ['local', '0.2.0', 'local'], ['remote', '0.3.0', 'lock'], ['rules', '0.1.0', 'local']],
	);
	assert.equal(record.modules.find(m => m.name === 'remote')?.source, src);
	assert.ok(lines.includes('! empty-repo: no yena.json, skipped'));
	assert.deepEqual(await readImageRecord(home), JSON.parse(await readFile(path.join(home, 'yenapi-image.json'), 'utf8')));
});

test('a missing or broken record reads as none', async () => {
	assert.equal(await readImageRecord(await realpath(await mkdtemp(path.join(tmpdir(), 'yena-bake-none-')))), undefined);
});

test('dependency problems of the image set are printed as warnings and the build goes on', async () => {
	await writeModule(path.join(home, 'modules', 'needy'), {name: 'needy', version: '0.1.0', dependencies: {core: {source: 'core', version: '^2.0.0'}}});
	const lines: string[] = [];
	const record = await bakeModules(l => void lines.push(l));
	assert.ok(lines.includes('! needy needs core ^2.0.0, installed 1.0.0; run "mod update core"'), lines.join('|'));
	assert.ok(record.modules.some(m => m.name === 'needy'));
});
