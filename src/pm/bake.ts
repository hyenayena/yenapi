import {readdir, readFile, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {MANIFEST_FILE, readManifest} from './manifest.js';
import {installPinned} from './manager.js';
import {lockEntries} from './lock-root.js';
import {modulesDir, root} from './folders.js';
import {REQUIRED_MODULES} from './required.js';
import {run, type Log} from './run.js';
import {dependencyProblems, problemText} from './versions.js';

export type ImageRecord = {
	builtAt: string;
	modules: {name: string; version: string; from: 'local' | 'lock'; source?: string; commit?: string}[];
};

export const IMAGE_RECORD = 'yenapi-image.json';
const LOCK_FILE = 'yenapi-modules.json';

const subdirs = async (dir: string): Promise<string[]> =>
	(await readdir(dir, {withFileTypes: true}).catch(() => /* quiet: the image build has no log; a missing folder has no modules */ []))
		.filter(e => e.isDirectory() && !e.name.startsWith('.'))
		.map(e => e.name)
		.sort();

const exists = (p: string) =>
	stat(p).then(
		() => true,
		() => false,
	);

// A folder without a manifest (a new module's empty repo) is not a module yet: it stays out of the image record.
const moduleDirs = async (log?: Log): Promise<string[]> => {
	const out: string[] = [];
	for (const name of await subdirs(modulesDir)) {
		if (await exists(path.join(modulesDir, name, MANIFEST_FILE))) out.push(name);
		else log?.(`! ${name}: no ${MANIFEST_FILE}, skipped`);
	}
	return out;
};

/** Puts the modules yena cannot run without into the image; the others are installed into its data while it runs. */
export async function bakeModules(log: Log): Promise<ImageRecord> {
	if (process.env.YENA_DATA) throw new Error('bakeModules runs at image build time, without YENA_DATA');
	const local = await moduleDirs(log);
	const locked = await lockEntries();
	const missing = REQUIRED_MODULES.filter(name => !local.includes(name));
	if (missing.length > 0) await installPinned(missing.map(name => ({spec: locked[name]?.source ?? name, ...(locked[name]?.commit !== undefined && {commit: locked[name].commit})})), log);
	for (const name of local) {
		const dir = path.join(modulesDir, name);
		const manifest = await readManifest(dir);
		if (!manifest.install) continue;
		log(`$ ${name}: ${manifest.install}`);
		await run(manifest.install, [], {cwd: dir, shell: true, log, scrubEnv: true});
	}

	const manifests = await Promise.all((await moduleDirs()).map(name => readManifest(path.join(modulesDir, name))));
	for (const problem of dependencyProblems(manifests.map(m => ({name: m.name, version: m.version, dependencies: m.dependencies})))) {
		log(`! ${problemText(problem)}`);
	}

	const lock = JSON.parse(await readFile(path.join(root, LOCK_FILE), 'utf8').catch(() => '{}')) as {
		modules?: Record<string, {source?: string; commit?: string}>;
	};
	const record: ImageRecord = {builtAt: new Date().toISOString(), modules: []};
	for (const name of await moduleDirs()) {
		const manifest = await readManifest(path.join(modulesDir, name));
		const entry = lock.modules?.[name];
		const fromLock = !local.includes(name);
		record.modules.push({
			name,
			version: manifest.version,
			from: fromLock ? 'lock' : 'local',
			...(entry?.source && {source: entry.source}),
			...(fromLock && entry?.commit && {commit: entry.commit}),
		});
	}
	await writeFile(path.join(root, IMAGE_RECORD), JSON.stringify(record, null, '\t') + '\n');
	return record;
}

export async function readImageRecord(codeRoot: string = root): Promise<ImageRecord | undefined> {
	try {
		const data = JSON.parse(await readFile(path.join(codeRoot, IMAGE_RECORD), 'utf8')) as Partial<ImageRecord>;
		return typeof data.builtAt === 'string' && Array.isArray(data.modules) ? (data as ImageRecord) : undefined;
	} catch {
		return undefined;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	const record = await bakeModules(line => console.log(line));
	console.log(`Image modules: ${record.modules.map(m => `${m.name}@${m.version} (${m.from})`).join(', ')}`);
}
