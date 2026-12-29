import {spawnSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {MODULE_NAME, readManifest} from '../src/pm/manifest.js';
import {OFFICIAL_ORG} from '../src/pm/source.js';

/**
 * Puts the modules a CI job checks into modules/, as plain checkouts with their npm packages, without their install
 * scripts (those download Claude Code, speech models and the like, which no test needs).
 *
 *   ci-modules.ts --locked      the modules yenapi-modules.json names, at its commits
 *   ci-modules.ts <module…>     these modules and everything they depend on, optional ones too, at develop;
 *                               a module that is already in modules/ stays as it is
 */

const root = fileURLToPath(new URL('..', import.meta.url));
const modulesDir = path.join(root, 'modules');

function run(cmd: string, args: string[], cwd = root): void {
	const r = spawnSync(cmd, args, {cwd, stdio: 'inherit'});
	if (r.error) throw r.error;
	if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited with code ${r.status}`);
}

function fetchModule(name: string, ref: string): string {
	if (!MODULE_NAME.test(name)) throw new Error(`Not a module name: ${name}`);
	const dir = path.join(modulesDir, name);
	if (!existsSync(dir)) {
		console.log(`${name}: ${ref}`);
		run('git', ['init', '-q', dir]);
		run('git', ['-C', dir, 'fetch', '-q', '--depth', '1', `${OFFICIAL_ORG}/${name}.git`, ref]);
		run('git', ['-C', dir, 'checkout', '-q', '--detach', 'FETCH_HEAD']);
	}
	if (existsSync(path.join(dir, 'package-lock.json'))) run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], dir);
	return dir;
}

async function fetchWithDependencies(names: string[]): Promise<void> {
	const queue = [...names];
	const seen = new Set(queue);
	for (const name of queue) {
		const {dependencies} = await readManifest(fetchModule(name, 'develop'));
		for (const dep of Object.keys(dependencies)) {
			if (seen.has(dep)) continue;
			seen.add(dep);
			queue.push(dep);
		}
	}
}

const args = process.argv.slice(2);
if (args.length === 0) throw new Error('usage: ci-modules.ts --locked | <module…>');
if (args[0] === '--locked') {
	const lock = JSON.parse(readFileSync(path.join(root, 'yenapi-modules.json'), 'utf8')) as {modules: Record<string, {commit: string}>};
	for (const [name, {commit}] of Object.entries(lock.modules)) fetchModule(name, commit);
} else await fetchWithDependencies(args);
