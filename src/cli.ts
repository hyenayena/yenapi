#!/usr/bin/env node
import {readFile, realpath, stat} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {register} from 'tsx/esm/api';
import type {BuildInfo, HeadlessMain, Logger, ModuleMain, ServiceHandler, StartupAlert} from './api.js';
import {createCredentialBroker} from './credentials.js';
import {clearDevFailure, devLaunchTarget, publicDevFailure, errorFailure, isDevChild, reportReady, resetTerminal, runDevChild, writeDevFailure} from './dev-launch.js';
import {createEventBus} from './events.js';
import {createHostLogger, installProcessHooks, readLogSetting, setHostLog} from './log/index.js';
import {createLogCommand, logLevelSetting} from './log-command.js';
import {terminalText} from './log/sanitize.js';
import {readMode, runningMode} from './mode.js';
import {createModeCommand} from './mode-command.js';
import {modCommand} from './pm/command.js';
import {rulesLayout, createRulesSlot, RULES_MODULE} from './rules-provider.js';
import {install, dataDir, moduleDataDir, RefusedInstall, modulesDir, overlayDir, resolveModules, root, stateDir, type ResolvedModule} from './pm/manager.js';
import type {Manifest} from './pm/manifest.js';
import {registerModuleHooks} from './pm/module-hooks.js';
import {createModuleRegistry} from './pm/registry.js';
import {resolveInside} from './pm/paths.js';
import {loadPlugins} from './pm/plugins.js';
import {loadableModules} from './pm/versions.js';
import {createReload, RELAUNCH_ENV, takeRelaunch, UPDATE_STATUS} from './reload.js';
import {connectService, restartingServiceAfterChange, startServiceServer, type ServiceConnection} from './service.js';
import {createUpdateCommand} from './update-command.js';
import {startUpdateCheck} from './updates.js';

const CORE = 'core';
// The status bin/serve starts the service again on at once (the same as a reload).
const RESTART_STATUS = 75;

register();

const argv = process.argv.slice(2);
const runMode = argv[0] === '--run';
const runArgs = argv[1] === '--' ? argv.slice(2) : argv.slice(1);
const catalogMode = argv[0] === '--catalog';
// The background service: the container's main process (bin/serve), which every window talks to.
const serveMode = argv[0] === '--serve';
const oneShot = runMode || catalogMode;

const findCore = (modules: ResolvedModule[]) => modules.find(m => m.manifest.name === CORE);

async function ensureCore(logger: Logger): Promise<ResolvedModule[]> {
	let {modules, skipped} = await resolveModules();
	if (!findCore(modules)) {
		if (catalogMode) throw new Error(`${CORE} is not installed`);
		const print = (line: string) => (oneShot || serveMode ? console.error(line) : console.log(line));
		logger.info('core missing, installing');
		print('core is not installed, downloading…');
		try {
			await install([], print);
		} catch (error) {
			if (!(error instanceof RefusedInstall)) throw error;
			logger.warn('restore failed', {err: error});
			print(`Warning: ${terminalText((error as Error).message, 600)}`);
		}
		({modules, skipped} = await resolveModules());
		if (!findCore(modules)) {
			await install([CORE], print);
			({modules, skipped} = await resolveModules());
		}
	}
	for (const m of skipped) {
		logger.warn('overlay module skipped', {module: m.name, version: m.version, imageVersion: m.imageVersion});
		console.warn(`Warning: overlay module ${m.name} ${m.version} skipped: the image has ${m.imageVersion}`);
	}
	const {modules: loadable, refused} = loadableModules(modules);
	for (const r of refused) {
		logger.warn('module not loaded', {module: r.name, reasons: r.reasons.length});
		console.warn(`Warning: module ${r.name} not loaded: ${terminalText(r.reasons.join('; '), 600)}`);
	}
	if (refused.length > 0) {
		alerts.push({
			text: `${refused.length} module(s) not loaded: ${refused.map(r => r.name).join(', ')}. mod list shows why`,
			detail: terminalText(refused[0]!.reasons[0]!, 300),
		});
	}
	registerModuleHooks({
		roots: overlayDir === undefined ? [modulesDir] : [modulesDir, overlayDir],
		winners: new Map(modules.map(m => [m.manifest.name, m.dir])),
		hostRoot: root,
		...(overlayDir !== undefined && {overlay: overlayDir}),
	});
	return loadable;
}

async function hostVersion(): Promise<string> {
	try {
		const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {version?: unknown};
		return typeof pkg.version === 'string' ? pkg.version : 'unknown';
	} catch {
		return 'unknown';
	}
}

async function rootInfo(): Promise<NonNullable<BuildInfo['root']>> {
	const state = await readMode(stateDir);
	return {mode: runningMode(root, state), path: root, workCopy: state.devRoot};
}

async function moduleSkill(dir: string, rel: string | undefined): Promise<string | undefined> {
	if (rel === undefined) return undefined;
	try {
		const base = await realpath(dir);
		const file = await realpath(path.join(dir, rel));
		return file.startsWith(base + path.sep) && (await stat(file)).isFile() ? file : undefined;
	} catch {
		return undefined;
	}
}

async function buildInfo(modules: {dir: string; manifest: Manifest}[]): Promise<BuildInfo> {
	const entries = await Promise.all(
		modules.map(async m => {
			const credentials = m.manifest.credentials ?? {};
			const declared = Object.keys(credentials).length > 0 && {credentials: {...credentials}};
			const skill = await moduleSkill(m.dir, m.manifest.skill);
			return {name: m.manifest.name, version: m.manifest.version, ...declared, ...(m.manifest.category && {category: m.manifest.category}), ...(skill && {skill})};
		}),
	);
	return {
		version: await hostVersion(),
		root: await rootInfo(),
		modules: entries
			.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
	};
}

const logSetting = process.env.YENA_DATA ? await readLogSetting(stateDir) : undefined;
const logger = createHostLogger({root: stateDir, env: process.env, setting: logSetting});
const credentials = createCredentialBroker();
const rulesSlot = createRulesSlot();
const rulesAccess = (build: BuildInfo) => ({
	slot: rulesSlot,
	layout: async () => rulesLayout((await resolveModules()).modules, build.root?.path, dataDir),
});
const logOptions = {logger, stateDir, writable: process.env.YENA_DATA !== undefined};
// Set once the app knows how it was started (relaunch) and where its checkout is (build info).
let appReload: (() => void) | undefined;
let appUpdate: (() => void) | undefined;
let checkoutsNow: string[] = [root, '/workplace/yenapi'];
const hostCommands = [
	// After a change the service starts again with the new modules (the window keeps its own until reload).
	restartingServiceAfterChange(modCommand, () => service),
	createUpdateCommand({
		stateDir,
		checkouts: () => checkoutsNow,
		log: logger.child('updates'),
		restarts: () => ({...(appUpdate && {updateYenapi: appUpdate}), ...(appReload && {reload: appReload})}),
	}),
	await createModeCommand({stateDir, codeRoot: root, writable: logOptions.writable, extraSettings: () => [logLevelSetting(logOptions)]}),
	createLogCommand(logOptions),
];
setHostLog(logger);
installProcessHooks(logger);

if (process.env.YENA_DATA) process.env.YENA_HOST_STATE = stateDir;

const relaunch = takeRelaunch(process.env);
// A window (and a one-shot run) sends the service commands to the background service when one runs.
const service: ServiceConnection | undefined = serveMode || catalogMode ? undefined : await connectService().catch(() => undefined);
if (relaunch) {
	const reload = createReload({log: logger});
	// A reload may follow new modules: the service starts again too, so both run the same code.
	appReload = () => {
		void service?.restart();
		reload();
	};
	appUpdate = createReload({log: logger, status: UPDATE_STATUS});
}

const devChild = isDevChild(process.env) && process.send !== undefined;
let ready = false;
async function markReady() {
	if (!devChild || ready) return;
	ready = true;
	await clearDevFailure(stateDir).catch(() => {});
	reportReady();
}

const alerts: StartupAlert[] = [];
const devRoot = devLaunchTarget(process.env, root, await readMode(stateDir));
if (devRoot !== undefined) {
	logger.info('dev start', {devRoot});
	const outcome = await runDevChild({devRoot, args: argv, env: relaunch ? {...process.env, [RELAUNCH_ENV]: '1'} : process.env, stateDir});
	if (outcome.kind === 'done') {
		logger.info('dev run ended', {code: outcome.code});
		process.exit(outcome.code);
	}
	resetTerminal();
	logger.warn('dev start failed, running the image', {devRoot});
	const reason = terminalText(outcome.reason, 300).split('\n')[0];
	console.error(`Warning: dev mode: ${devRoot} failed to start (${reason}); running the image`);
	alerts.push({text: `Dev mode: ${devRoot} failed to start, running the image. Run fix to repair it.`, detail: reason});
}

async function main() {
	logger.info('start', {
		version: process.env.npm_package_version,
		node: process.version,
		platform: process.platform,
		arch: process.arch,
		cwd: process.cwd(),
		hasYenaHome: process.env.YENA_HOME !== undefined,
		hasYenaData: process.env.YENA_DATA !== undefined,
		tty: Boolean(process.stdout.isTTY),
	});
	if ((catalogMode || serveMode) && argv.length > 1) {
		throw Object.assign(new Error(`${argv[0]} takes no arguments`), {exitCode: 2});
	}
	const modules = await ensureCore(logger);
	const {dir, manifest} = findCore(modules) as ResolvedModule;
	if (oneShot || serveMode) return runHeadless(dir, manifest, modules);
	if (!manifest.entry) throw new Error(`${CORE}/yena.json has no "entry"`);
	const entry = await resolveInside(dir, manifest.entry, 'entry');

	const mod = (await import(pathToFileURL(entry).href)) as {default?: ModuleMain};
	if (typeof mod.default !== 'function') throw new Error(`${manifest.entry} must export a default function`);

	const events = createEventBus();
	logger.info('modules discovered', {
		modules: modules.map(m => ({name: m.manifest.name, version: m.manifest.version, runtime: m.manifest.runtime, origin: m.origin})),
	});
	const build = await buildInfo(modules);
	const plugins = await loadPlugins({
		modules,
		host: {commands: hostCommands},
		events,
		dataDirFor: moduleDataDir,
		log: line => console.warn(`Warning: ${line}`),
		logger,
		build,
		devFailure: () => publicDevFailure(stateDir),
		credentials,
		rules: rulesAccess(build),
	});
	logger.info('core loaded', {module: manifest.name, version: manifest.version});
	if (!rulesSlot.current()) {
		logger.warn('rules module not loaded');
		console.warn(`Warning: the ${RULES_MODULE} module is not loaded, so the modules that need it are off and no module data can be exported; run: mod install ${RULES_MODULE}`);
	}
	// The checkout the user updates on the host: the dev working copy, the root in dev mode, or the container's copy.
	const checkouts = [build.root?.workCopy, root, '/workplace/yenapi'].filter((d): d is string => typeof d === 'string');
	checkoutsNow = checkouts;
	const updates = await startUpdateCheck({stateDir, checkouts, events, log: logger.child('updates')}).catch(() => undefined);
	if (updates) alerts.push(updates);
	await mod.default({
		commands: [...hostCommands, ...plugins],
		dataDir: await moduleDataDir(manifest.name),
		events,
		log: logger.child('core'),
		modules: createModuleRegistry({hostVersion: build.version, log: logger.child('modules'), rules: rulesSlot.current}),
		build,
		...(alerts.length > 0 && {alerts}),
		...(appReload && {reload: appReload}),
		...(service && {service}),
	});
	await markReady();
}

async function runHeadless(dir: string, manifest: Manifest, modules: ResolvedModule[]) {
	if (!manifest.headless) {
		throw new Error(`${CORE} ${manifest.version} cannot run commands from the terminal; update it with: mod update ${CORE}`);
	}
	const file = await resolveInside(dir, manifest.headless, 'headless');
	const mod = (await import(pathToFileURL(file).href)) as {default?: HeadlessMain};
	if (typeof mod.default !== 'function') throw new Error(`${manifest.headless} must export a default function`);

	const events = createEventBus();
	const build = await buildInfo(modules);
	const plugins = await loadPlugins({
		modules,
		host: {commands: hostCommands},
		events,
		dataDirFor: moduleDataDir,
		log: line => console.warn(`Warning: ${line}`),
		logger,
		build,
		devFailure: () => publicDevFailure(stateDir),
		credentials,
		rules: rulesAccess(build),
	});
	const started = Date.now();
	let status = 'ok';
	const yena = {
		commands: [...hostCommands, ...plugins],
		dataDir: await moduleDataDir(manifest.name),
		events,
		log: logger.child('core'),
		modules: createModuleRegistry({hostVersion: build.version, log: logger.child('modules'), rules: rulesSlot.current}),
		build,
		...(service && {service}),
	};
	if (serveMode) return runService(mod.default, yena, manifest);
	await markReady();
	try {
		await mod.default(yena, catalogMode ? {args: [], catalog: true} : {args: runArgs});
	} catch (error) {
		status = 'error';
		throw error;
	} finally {
		logger.info('headless run', {ms: Date.now() - started, status});
	}
}

/** The service: core starts the service commands and hands over its handler; the socket keeps the process alive. */
async function runService(main: HeadlessMain, yena: Parameters<HeadlessMain>[0], manifest: Manifest) {
	let handler: ServiceHandler | undefined;
	await main(yena, {args: [], serve: {listen: h => void (handler = h)}});
	if (!handler) throw new Error(`${CORE} ${manifest.version} cannot run as the background service; update it with: mod update ${CORE}`);
	const log = logger.child('service');
	// The restart a window asks for ends the process; bin/serve starts it again at once.
	const restart = () => {
		process.exitCode = RESTART_STATUS;
		setTimeout(() => process.exit(RESTART_STATUS), 300).unref();
	};
	await startServiceServer({handler, log, restart});
	logger.info('service started', {modules: yena.commands.length});
	console.error('yena service running');
	await markReady();
	const stop = () => {
		log.info('service stopping');
		process.exit(0);
	};
	process.once('SIGTERM', stop);
	process.once('SIGINT', stop);
}

const finish = (code: number) => {
	process.stdout.write('', () => process.exit(code));
};

main().then(
	() => {
		if (oneShot) finish(0);
	},
	async error => {
		logger.error('fatal', {err: error});
		if (devChild && !ready) await writeDevFailure(stateDir, {devRoot: root, pid: process.pid, ...errorFailure(error)}).catch(() => {});
		const raw = error instanceof Error ? error.message : String(error);
		const shown = terminalText(raw, 4 * 1024).split('\n').slice(0, 21);
		console.error(`Error: ${shown.join('\n')}`);
		const code = (error as {exitCode?: unknown} | null)?.exitCode === 2 ? 2 : 1;
		if (oneShot || serveMode || (devChild && !ready)) finish(code);
		else process.exitCode = 1;
	},
);
