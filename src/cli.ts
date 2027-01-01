#!/usr/bin/env node
import {readFile, realpath, stat} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {register} from 'tsx/esm/api';
import type {BuildInfo, CommandContext, CommandSwap, HeadlessMain, LineRunner, Logger, ServiceHandler, UiCalls, UiCatalogProvider} from './api.js';
import {createCredentialBroker} from './credentials.js';
import {clearDevFailure, devLaunchTarget, publicDevFailure, errorFailure, isDevChild, reportReady, resetTerminal, runDevChild, writeDevFailure} from './dev-launch.js';
import {createEventBus} from './events.js';
import {createHostLogger, installProcessHooks, noted, tracedCommand, readLogSetting, setHostLog} from './log/index.js';
import {createLogCommand, logLevelSetting} from './log-command.js';
import {terminalText} from './log/sanitize.js';
import {readMode, runningMode} from './mode.js';
import {createModeCommand} from './mode-command.js';
import {modCommand} from './pm/command.js';
import {rulesLayout, createRulesSlot, RULES_MODULE} from './rules-provider.js';
import {ChangeStore, withSkills, type Changes} from './pm/changes.js';
import {withWork} from './pm/work-command.js';
import {install} from './pm/manager.js';
import {RefusedInstall} from './pm/stage-install.js';
import {resolveModules, type ResolvedModule} from './pm/installed.js';
import {changesDir, dataDir, moduleDataDir, modulesDir, overlayDir, root, stateDir} from './pm/folders.js';
import type {Manifest} from './pm/manifest.js';
import {bumpGenerations, presentFile, registerModuleHooks, reloadState, updateModuleMap, withoutChanges, type ModuleMap} from './pm/module-hooks.js';
import type {Live} from './pm/inspect.js';
import {createModuleRegistry} from './pm/registry.js';
import {resolveInside} from './pm/paths.js';
import {loadPluginSet, pluginCandidates, type LoadPluginsOptions} from './pm/plugins.js';
import {CHANGED_FLAG, createReloader, MODULES_RELOADED_TOPIC, STRICT_FLAG, withReload} from './pm/reload.js';
import {setActivator} from './pm/activate.js';
import {confirmPending, pauseTrial, type PendingModule, startPending} from './pm/pending.js';
import {isRequiredModule} from './pm/required.js';
import {run} from './pm/run.js';
import {missingCommands, readModuleSkills} from './pm/skills.js';
import {dropUnusedPython, modulePython} from './pm/python.js';
import {loadableModules} from './pm/versions.js';
import {connectService, serviceDir, startServiceServer, type ServiceConnection} from './service.js';
import {createLinkCommand} from './link/command.js';
import {createLinkEndpoint} from './link/endpoint.js';
import {createCatalogChannel, withAutostart} from './link/channels/catalog.js';
import {createChatChannel} from './link/channels/chat.js';
import {createRunChannel} from './link/channels/run.js';
import {createModulesChannel} from './link/channels/modules.js';
import {ALERTS_TOPIC, createNotices} from './link/channels/notices.js';
import {createTermChannel} from './link/channels/term.js';
import {createTerminalCommand} from './link/terminal-command.js';
import {bundleUi} from './link/ui-bundle.js';
import {LinkSessions, type ChannelHandler} from './link/session.js';
import {Pairings} from './link/pairing.js';
import {LinkStore} from './link/store.js';
import {readServerConfig} from './server/config.js';
import {clientAddress} from './server/proxy.js';
import {createHostServer} from './server/server.js';
import {createRestartCommand} from './restart-command.js';
import {createUpdateCommand} from './update-command.js';
import {NOTICE_TOPIC, startUpdateCheck} from './updates.js';

const CORE = 'core';
// The status bin/serve starts the service again on at once (the same as a reload).
const RESTART_STATUS = 75;
// How long the service has to run with modules that came in with a restart before the ones before them are dropped.
const TRIAL_MS = Number(process.env.YENA_TRIAL_MS) > 0 ? Number(process.env.YENA_TRIAL_MS) : 20_000;
// A start with them that takes longer hangs (python libraries were installed when they were checked).
const TRIAL_START_MS = 5 * 60_000;

register();

const argv = process.argv.slice(2);
const runMode = argv[0] === '--run';
const runArgs = argv[1] === '--' ? argv.slice(2) : argv.slice(1);
const catalogMode = argv[0] === '--catalog';
// The service: the container's main process (bin/serve). yenapi has no window; the terminal UI is the yena app.
const serveMode = argv[0] === '--serve';
const oneShot = runMode || catalogMode;

const findCore = (modules: ResolvedModule[]) => modules.find(m => m.manifest.name === CORE);

async function ensureCore(logger: Logger): Promise<ResolvedModule[]> {
	let {modules, skipped} = await resolveModules();
	if (!findCore(modules)) {
		if (catalogMode) throw new Error(`${CORE} is not installed`);
		const print = (line: string) => console.error(line);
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
	registerModuleHooks(await moduleMap(modules, logger));
	return loadable;
}

const changeStore = new ChangeStore(changesDir);
/** The user's changes to the modules as found last, and those that do not load. */
const changesNow = new Map<string, Changes>();
const changesOff = new Map<string, string>();

/** Where the modules are, with the user's changes brought onto them as they are now. */
async function moduleMap(modules: readonly ResolvedModule[], log: Logger): Promise<ModuleMap> {
	const found = await changeStore.readAll(modules, (module, err) => log.warn('changes to a module not read', {module, err}));
	changesNow.clear();
	changesOff.clear();
	for (const [name, c] of found) {
		changesNow.set(name, c);
		for (const problem of c.problems) log.warn('a change to a module has no effect', {module: name, problem});
	}
	return {
		roots: overlayDir === undefined ? [modulesDir] : [modulesDir, overlayDir],
		winners: new Map(modules.map(m => [m.manifest.name, m.dir])),
		hostRoot: root,
		...(overlayDir !== undefined && {overlay: overlayDir}),
		...(found.size > 0 && {changes: found}),
	};
}

/** The modules a reload loads: as found now (the import hooks learn where they are), without the refused ones. */
async function reloadableModules(): Promise<ResolvedModule[]> {
	const {modules} = await resolveModules();
	updateModuleMap(await moduleMap(modules, logger));
	return loadableModules(modules).modules;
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

async function buildInfo(modules: {dir: string; manifest: Manifest}[]): Promise<BuildInfo> {
	const entries = await Promise.all(
		modules.map(async m => {
			const credentials = m.manifest.credentials ?? {};
			const declared = Object.keys(credentials).length > 0 && {credentials: {...credentials}};
			const {skills, problems} = await readModuleSkills(m.dir, m.manifest.skills);
			const taught = withSkills(skills, changesNow.get(m.manifest.name));
			for (const problem of problems) logger.warn('skill left out', {module: m.manifest.name, problem});
			return {name: m.manifest.name, version: m.manifest.version, ...declared, ...(m.manifest.category && {category: m.manifest.category}), ...(taught.length > 0 && {skills: taught})};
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
// Set once the checkout is known (build info).
let checkoutsNow: string[] = [root, '/workplace/yenapi'];
// Set in the service process: it ends with the restart status and bin/serve starts it again.
let restartSelf: (() => void) | undefined;
const restartService = async () => {
	if (restartSelf) return restartSelf();
	if (!service) throw new Error('the yenapi service is not running; start it with ./yenapi up');
	await service.restart();
};
// Set in the service process: mod reload runs there, where the modules run; a one-shot run sends it there.
let reloadHere: ((args: readonly string[], print: (line: string) => void) => Promise<void>) | undefined;
const reloadModules = async (args: readonly string[], ctx: CommandContext): Promise<void> => {
	if (reloadHere) return reloadHere(args, line => ctx.print(line));
	if (!service) throw new Error('mod reload changes the modules the yena service runs, and it is not running: start it with ./yenapi up');
	return service.reload(args, ctx);
};
// Set by checkApart for the run it starts: the modules without which that run fails.
const mustLoad = new Set((process.env.YENA_MUST_LOAD ?? '').split(',').filter(Boolean));
const checkApart = async (names: readonly string[]): Promise<void> => {
	await run(process.execPath, [...process.execArgv, process.argv[1]!, '--catalog'], {env: {YENA_MUST_LOAD: names.join(',')}, trace: logger.child('pm')});
};
// The commands of this process, once its modules are loaded: `mod check` compares skills and descriptions with them.
let liveCommands: Live | undefined;
const commandDocs = async (): Promise<Live['docs']> => {
	const core = findCore((await resolveModules()).modules);
	const kit = core && ((await import(pathToFileURL(path.join(core.dir, 'src/kit/text.ts')).href)) as {checkCommandDocs?: Live['docs']});
	return kit?.checkCommandDocs;
};
const pythonDir = path.join(stateDir, 'python');
const hostCommands = [
	withWork(withReload(modCommand, reloadModules), {
		changes: changeStore,
		tree: async () => ({hostRoot: root, modules: new Map((await resolveModules()).modules.map(m => [m.manifest.name, m.dir]))}),
		live: async () => liveCommands && {...liveCommands, docs: await commandDocs()},
		off: changesOff,
		writable: async () => (await rulesSlot.current()?.writable?.()) ?? [],
	}),
	createUpdateCommand({
		stateDir,
		checkouts: () => checkoutsNow,
		log: logger.child('updates'),
	}),
	createRestartCommand({
		// The launcher of a dev run falls back to the image, and a broken checkout must not keep yena from leaving it.
		check: () => (isDevChild(process.env) ? Promise.resolve() : checkApart([])),
		restart: async () => restartService(),
	}),
	await createModeCommand({
		stateDir,
		codeRoot: root,
		writable: logOptions.writable,
		modules: async () => loadableModules((await resolveModules()).modules).modules.map(m => ({name: m.manifest.name, version: m.manifest.version})),
		extraSettings: () => [logLevelSetting(logOptions)],
	}),
	createLogCommand(logOptions),
];
// The web server every module endpoint and the ui link share; it listens only in the service.
const hostServer = createHostServer({config: readServerConfig(process.env), log: logger.child('server')});
// The ui link's keys live in the host data; pending pairing codes only in the service's memory.
const linkStore = process.env.YENA_DATA ? new LinkStore(path.join(stateDir, 'link')) : undefined;
const linkPairings = new Pairings();
// Console lines from a paired ui run through core in the service (it hands over its runner there).
let lineRunner: LineRunner | undefined;
let uiCatalog: UiCatalogProvider | undefined;
const termChannel = createTermChannel({session: device => linkSessions.get(device), log: logger.child('link')});
const runChannel = createRunChannel({session: device => linkSessions.get(device), runner: () => lineRunner, log: logger.child('link'), terminal: termChannel.open});
const chatChannel = createChatChannel({socketPath: () => path.join(serviceDir(), 'chat.sock'), session: device => linkSessions.get(device), log: logger.child('link')});
// The modules' views for a yena app: built from their `ui` files on request; their calls reach the module that registered them.
const modulesChannel = createModulesChannel({
	modules: async () => (await resolveModules()).modules.map(m => ({name: m.manifest.name, version: m.manifest.version, dir: m.dir, ...(m.manifest.ui !== undefined && {ui: m.manifest.ui})})),
	log: logger.child('link'),
	bundle: (dir, entry) => bundleUi(dir, entry, undefined, presentFile),
});
// What the monolith's console showed on its own (updates offered, notices), sent to the yena apps.
const linkNotices = createNotices({sessions: () => linkSessions.all(), log: logger.child('link')});
const linkHandlers: Record<string, ChannelHandler> = {...runChannel.handlers, ...chatChannel.handlers, ...termChannel.handlers, ...createCatalogChannel(() => uiCatalog), ...modulesChannel.handlers};
const linkSessions = new LinkSessions({
	version: await hostVersion(),
	log: logger.child('link'),
	handlerFor: t => (Object.hasOwn(linkHandlers, t) ? linkHandlers[t] : undefined),
	onAttach: session => runChannel.onAttach(session),
	onBlocked: (session, m, pattern) => {
		if (m.t === 'chat' || m.t === 'chat.open') chatChannel.blocked(session.device, pattern);
		else runChannel.blocked(session.device, m, pattern);
	},
	stillPaired: auth => linkStore?.byKey(auth.transport.remoteStatic)?.name === auth.device,
	onFresh: (session, _previous, started) => {
		linkNotices.onFresh(session, started);
		runChannel.onFresh(session);
		chatChannel.onFresh(session, started);
		termChannel.onFresh(session);
	},
});
const forgetDevice = (name: string): void => {
	linkSessions.forget(name);
	runChannel.forget(name);
	chatChannel.forget(name);
	termChannel.forget(name);
};
hostCommands.push(createTerminalCommand());
hostCommands.push(createLinkCommand({store: linkStore, pairings: linkPairings, baseUrl: () => hostServer.baseUrl(), log: logger.child('link'), onForget: forgetDevice}));
setHostLog(logger);
installProcessHooks(logger);

if (process.env.YENA_DATA) process.env.YENA_HOST_STATE = stateDir;

// A one-shot run sends the service commands to the service when it runs.
const service: ServiceConnection | undefined = serveMode || catalogMode ? undefined : await connectService().catch(noted('service not reached', undefined, 'info'));

// Installed, updated and removed modules reach the service at once; without one there is nothing to change.
if (service || serveMode) {
	setActivator({
		reload: (names, log, strict) => reloadModules([strict ? STRICT_FLAG : CHANGED_FLAG, ...names], {print: log} as CommandContext),
		check: checkApart,
		restart: restartService,
	});
}

const devChild = isDevChild(process.env) && process.send !== undefined;
let ready = false;
async function markReady() {
	if (!devChild || ready) return;
	ready = true;
	await clearDevFailure(stateDir).catch(noted('dev failure record not removed', undefined, 'warn'));
	reportReady();
}

const devRoot = devLaunchTarget(process.env, root, await readMode(stateDir));
if (devRoot !== undefined) {
	logger.info('dev start', {devRoot});
	const outcome = await runDevChild({devRoot, args: argv, env: process.env, stateDir, ...(serveMode && {restartStatus: RESTART_STATUS})});
	if (outcome.kind === 'done') {
		logger.info('dev run ended', {code: outcome.code});
		process.exit(outcome.code);
	}
	resetTerminal();
	logger.warn('dev start failed, running the image', {devRoot});
	const reason = terminalText(outcome.reason, 300).split('\n')[0];
	console.error(`Warning: dev mode: ${devRoot} failed to start (${reason}); running the image`);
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
	if (!oneShot && !serveMode) {
		throw Object.assign(new Error('yenapi has no window: it runs as the service (--serve) or runs one console line (--run <words>, --catalog). The terminal UI is the yena app.'), {exitCode: 2});
	}
	if (serveMode) await startTrial();
	const modules = await ensureCore(logger);
	const {dir, manifest} = findCore(modules) as ResolvedModule;
	return runHeadless(dir, manifest, modules);
}

let wentBack: PendingModule[] = [];
let trial: NodeJS.Timeout | undefined;
async function startTrial(): Promise<void> {
	const {watch, back} = await startPending();
	wentBack = back;
	if (back.length > 0) console.error(`Warning: the service did not run with ${back.map(m => `${m.name} ${m.version}`).join(', ')}; the versions before are back`);
	if (!watch) return;
	process.once('exit', code => {
		if (trial && (code === 0 || code === RESTART_STATUS)) pauseTrial();
	});
	trial = setTimeout(() => {
		logger.error('the service did not start in time with the new modules', {ms: TRIAL_START_MS});
		process.exit(1);
	}, TRIAL_START_MS);
}

function trialRuns(): void {
	if (!trial) return;
	clearTimeout(trial);
	trial = setTimeout(() => {
		trial = undefined;
		confirmPending().catch(noted('the modules before the restart were not dropped', undefined, 'warn'));
	}, TRIAL_MS);
}

async function runHeadless(dir: string, manifest: Manifest, modules: ResolvedModule[]) {
	if (!manifest.headless) {
		throw new Error(`${CORE} ${manifest.version} cannot run commands from the terminal; update it with: mod update ${CORE}`);
	}
	const file = await resolveInside(dir, manifest.headless, 'headless');
	const mod = (await import(pathToFileURL(file).href)) as {default?: HeadlessMain};
	if (typeof mod.default !== 'function') throw new Error(`${manifest.headless} must export a default function`);

	const events = createEventBus();
	logger.info('modules discovered', {
		modules: modules.map(m => ({name: m.manifest.name, version: m.manifest.version, runtime: m.manifest.runtime, origin: m.origin})),
	});
	const build = await buildInfo(modules);
	const pluginOptions: LoadPluginsOptions = {
		modules,
		python: (name, requirements) => modulePython(name, requirements, {dir: pythonDir}),
		host: {commands: hostCommands},
		events,
		dataDirFor: moduleDataDir,
		log: line => console.warn(`Warning: ${line}`),
		logger,
		build,
		devFailure: () => publicDevFailure(stateDir),
		credentials,
		rules: rulesAccess(build),
		server: hostServer,
		ui: modulesChannel,
		changes: {
			of: changesNow,
			off: changesOff,
			leaveOut: (name, along) => {
				withoutChanges(name);
				bumpGenerations(new Set([name, ...along]));
			},
		},
	};
	const pluginSet = await loadPluginSet(pluginOptions);
	const missing = pluginCandidates(modules).map(m => m.manifest.name).filter(n => mustLoad.has(n) && !pluginSet.some(p => p.name === n));
	if (missing.length > 0) throw new Error(`${missing.join(', ')} did not load`);
	for (const c of hostCommands) tracedCommand(c, logger);
	const plugins = pluginSet.flatMap(p => p.commands);
	const known = [...hostCommands, ...plugins];
	liveCommands = {
		get commands() {
			return yena.commands;
		},
		of: name => pluginSet.find(p => p.name === name)?.commands,
	};
	for (const m of serveMode ? build.modules : []) {
		for (const s of m.skills ?? []) {
			const missing = missingCommands(s, known);
			if (missing.length > 0) logger.warn('skill names commands that are not here', {module: m.name, skill: s.name, missing});
		}
	}
	if (!rulesSlot.current() && serveMode) {
		logger.warn('rules module not loaded');
		console.warn(`Warning: the ${RULES_MODULE} module is not loaded, so the modules that need it are off and no module data can be exported; run: mod install ${RULES_MODULE}`);
	}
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
		registerUi: (calls: UiCalls) => modulesChannel.register(manifest.name, calls),
	};
	if (serveMode) {
		await dropUnusedPython(pythonDir, new Set(pluginSet.flatMap(p => p.python ?? []))).catch(noted('python libraries not cleaned up', undefined, 'warn'));
		// The checkout the user updates on the server: the dev working copy, the root in dev mode, or the container's copy.
		checkoutsNow = [build.root?.workCopy, root, '/workplace/yenapi'].filter((d): d is string => typeof d === 'string');
		events.on(NOTICE_TOPIC, payload => linkNotices.notice(payload));
		linkNotices.setAsk(add => events.emit(ALERTS_TOPIC, {add}));
		const updates = await startUpdateCheck({stateDir, checkouts: checkoutsNow, events, log: logger.child('updates'), onAlert: a => linkNotices.setAlerts(a ? [a] : [])}).catch(noted('update check did not start', undefined, 'warn'));
		if (updates) {
			logger.info('updates offered', {text: updates.text});
			linkNotices.setAlerts([updates]);
		}
		if (wentBack.length > 0) {
			const text = `yena did not run with ${wentBack.map(m => `${m.name} ${m.version}`).join(', ')}, so the versions before are back`;
			linkNotices.setAlerts([{text, detail: 'log problems shows what failed'}, ...(updates ? [updates] : [])]);
		}
		let swap: CommandSwap | undefined;
		reloadHere = createReloader({
			options: pluginOptions,
			plugins: pluginSet,
			hostCommands,
			resolve: reloadableModules,
			bump: bumpGenerations,
			state: reloadState,
			// core's list, then the host's own (the catalogue marks the window's autostart commands from it).
			swap: () =>
				swap &&
				(async (removed, added) => {
					await swap!(removed, added);
					const gone = new Set(removed);
					yena.commands.splice(0, yena.commands.length, ...yena.commands.filter(c => !gone.has(c)), ...added);
				}),
			onModules: async now => {
				const fresh = await buildInfo(now);
				build.modules.splice(0, build.modules.length, ...fresh.modules);
			},
			onReloaded: done => events.emit(MODULES_RELOADED_TOPIC, done),
			log: logger.child('reload'),
		});
		return runService(mod.default, yena, manifest, s => void (swap = s));
	}
	await markReady();
	// Before a restart onto a new core: its service part has to start too. No commands, so nothing of the modules runs twice.
	if (catalogMode && mustLoad.has(CORE)) await mod.default({...yena, commands: []}, {args: [], serve: {listen() {}, lines() {}, catalog() {}, swap() {}}});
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
async function runService(main: HeadlessMain, yena: Parameters<HeadlessMain>[0], manifest: Manifest, swap: (s: CommandSwap) => void) {
	let handler: ServiceHandler | undefined;
	await main(yena, {args: [], serve: {listen: h => void (handler = h), lines: r => void (lineRunner = r), catalog: p => void (uiCatalog = withAutostart(p, yena.commands)), swap}});
	if (!handler) throw new Error(`${CORE} ${manifest.version} cannot run as the background service; update it with: mod update ${CORE}`);
	const log = logger.child('service');
	// A restart (asked by a console run or by update) ends the process; bin/serve starts it again at once.
	const restart = () => {
		process.exitCode = RESTART_STATUS;
		setTimeout(() => process.exit(RESTART_STATUS), 300).unref();
	};
	restartSelf = restart;
	await startServiceServer({handler, log, restart, ...(reloadHere && {reload: reloadHere})});
	if (linkStore) {
		const endpoint = createLinkEndpoint({
			store: linkStore,
			pairings: linkPairings,
			log: logger.child('link'),
			clientAddress,
			onAuthenticated: async (auth, ws) => {
				const session = await linkSessions.accept(auth, ws);
				// When it last came is what tells the owner a lost device is still in use (link devices).
				if (session) linkStore.seen(session.device);
				return session;
			},
		});
		hostServer.registerHostUpgrade('/ui', endpoint.handle);
	}
	hostServer.start();
	const serverState = hostServer.status();
	if (serverState.state === 'failed') console.error(`Warning: the web server is off: ${terminalText(serverState.error ?? 'unknown error', 300)}`);
	logger.info('service started', {modules: yena.commands.length});
	console.error('yena service running');
	// A fresh image: only what yena itself needs is there.
	if (yena.build?.modules.every(m => isRequiredModule(m.name))) console.error('No modules yet. Add the ones yena offers for a start: yenapi mod install. Then the models you want: yenapi mod install claude, gemini or grok, one or several');
	await markReady();
	trialRuns();
	const stop = () => {
		log.info('service stopping');
		hostServer.stop();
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
		// A line typed wrong is the user's to fix: the run was refused, nothing broke.
		const kind = (error as {kind?: unknown} | null)?.kind;
		if (kind !== undefined && kind !== 'failed') logger.info('run refused', {err: error});
		else logger.error('fatal', {err: error});
		if (devChild && !ready) await writeDevFailure(stateDir, {devRoot: root, pid: process.pid, ...errorFailure(error)}).catch(noted('dev failure not recorded', undefined, 'warn'));
		const raw = error instanceof Error ? error.message : String(error);
		const shown = terminalText(raw, 4 * 1024).split('\n').slice(0, 21);
		console.error(`Error: ${shown.join('\n')}`);
		const code = (error as {exitCode?: unknown} | null)?.exitCode === 2 ? 2 : 1;
		finish(code);
	},
);
