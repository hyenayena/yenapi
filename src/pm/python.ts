import {createHash, randomUUID} from 'node:crypto';
import {access, mkdir, readdir, rename, rm} from 'node:fs/promises';
import path from 'node:path';
import {hostLog} from '../log/index.js';
import {run} from './run.js';

// One library at one exact version, so a module gets the same code everywhere: "numpy==2.3.1", "rich[jupyter]==14.0.0".
const REQUIREMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9._,-]+\])?==[A-Za-z0-9][A-Za-z0-9.+!-]*$/;
const MAX = 50;

export function requirementsProblem(value: unknown): string | undefined {
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX) return `"python" must be a list of 1 to ${MAX} libraries`;
	const bad = value.find(v => typeof v !== 'string' || !REQUIREMENT.test(v));
	return bad === undefined ? undefined : `"python": ${JSON.stringify(bad)} must name one exact version, as "numpy==2.3.1"`;
}

type Deps = {dir: string; exec?: typeof run};

const interpreter = (venv: string): string => path.join(venv, 'bin', 'python');

/**
 * The Python of a module with the libraries it asks for: an environment of its own in yena's data, made when it is not
 * there yet. Its name holds the libraries and the Python version, so a new version of a module gets a new one and the old
 * one still works if the module goes back.
 */
export async function modulePython(module: string, requirements: readonly string[], {dir, exec = run}: Deps): Promise<string> {
	const version = (await exec('python3', ['-c', 'import sys; print(sys.version.split()[0])'], {scrubEnv: true})).trim();
	const hash = createHash('sha256').update(JSON.stringify([version, process.arch, [...requirements].sort()])).digest('hex').slice(0, 16);
	const venv = path.join(dir, `${module}@${hash}`);
	const has = () => access(interpreter(venv)).then(() => true, () => false);
	if (await has()) return interpreter(venv);

	const log = hostLog().child('pm');
	const started = Date.now();
	log.info('python libraries install started', {module, count: requirements.length});
	await mkdir(dir, {recursive: true, mode: 0o700});
	const staging = path.join(dir, `.${randomUUID()}`);
	try {
		await exec('python3', ['-m', 'venv', '--system-site-packages', staging], {scrubEnv: true, trace: log});
		await exec(interpreter(staging), ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--no-cache-dir', '--quiet', ...requirements], {scrubEnv: true, trace: log});
		try {
			await rename(staging, venv);
		} catch (err) {
			// Another process made the same one meanwhile.
			if (!(await has())) throw err;
		}
	} finally {
		await rm(staging, {recursive: true, force: true});
	}
	log.info('python libraries installed', {module, ms: Date.now() - started});
	return interpreter(venv);
}

/** Drops the environments no loaded module uses; at the start of the service, when nothing goes back any more. */
export async function dropUnusedPython(dir: string, used: ReadonlySet<string>): Promise<void> {
	let names: string[];
	try {
		names = await readdir(dir);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
		throw err;
	}
	for (const name of names) {
		// One being made now, by a console run, starts with a dot.
		if (name.startsWith('.') || used.has(interpreter(path.join(dir, name)))) continue;
		await rm(path.join(dir, name), {recursive: true, force: true});
		hostLog().child('pm').info('python libraries dropped', {environment: name});
	}
}
