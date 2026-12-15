import {stat} from 'node:fs/promises';
import type {Logger, UiCalls} from '../../api.js';
import {ProtocolError, type ChannelHandler, type LinkSession, type Message} from '../session.js';
import {bundleUi, type UiBundle} from '../ui-bundle.js';

const ID = /^[A-Za-z0-9-]{1,32}$/;
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const OP = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const HASH = /^[0-9a-f]{64}$/;
// One data piece carries this much of a bundle (its base64 fits a message).
const PIECE = 32 * 1024;
// A call's argument or value travels in one message.
export const CALL_BYTES = 48 * 1024;
const ERROR_CHARS = 2000;
export const MAX_CALLS = 16;

/** A module the service runs, with its `ui` file when it has views for a yena app. */
export type UiModuleInfo = {name: string; version: string; dir: string; ui?: string};

export type ModulesChannelDeps = {
	modules: () => Promise<readonly UiModuleInfo[]>;
	log: Logger;
	bundle?: (dir: string, entry: string) => Promise<UiBundle>;
};

const only = (m: Message, keys: readonly string[]): void => {
	for (const k of Object.keys(m)) if (!keys.includes(k)) throw new ProtocolError(`unexpected field "${k}" in ${String(m.t)}`);
};

const errorText = (err: unknown): string => String((err as {message?: unknown} | null)?.message ?? err).slice(0, ERROR_CHARS);

/** What the files that went into a bundle look like now (size and change time of each); undefined when one is gone. */
async function stampOf(inputs: readonly string[]): Promise<string | undefined> {
	try {
		const all = await Promise.all(inputs.map(async f => {
			const st = await stat(f);
			return `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
		}));
		return all.join('|');
	} catch {
		return undefined;
	}
}

type Kept = {key: string; bundle: UiBundle; stamp?: string};

/**
 * The modules channel: the modules with views for a yena app and their bundles (built here from each module's `ui`
 * file; a built one is kept while none of the files that went in changed, so a change on disk shows without a new
 * version and an unchanged module is not built again), and the views' calls to their modules.
 */
export function createModulesChannel(deps: ModulesChannelDeps) {
	const bundle = deps.bundle ?? bundleUi;
	const calls = new Map<string, UiCalls>();
	const built = new Map<string, Kept>();
	const building = new Map<string, Promise<UiBundle>>();
	const pending = new Map<string, number>();

	/** The module's bundle: the kept one while its files are as they were, else built again (once, however many ask). */
	const build = (m: UiModuleInfo): Promise<UiBundle> => {
		const key = `${m.dir}\0${m.ui}\0${m.version}`;
		const running = building.get(m.name);
		if (running) return running;
		const job = (async () => {
			const kept = built.get(m.name);
			if (kept?.key === key && kept.stamp !== undefined && (await stampOf(kept.bundle.inputs ?? [])) === kept.stamp) return kept.bundle;
			const b = await bundle(m.dir, m.ui!);
			// Stamped after the build: a file changed while it ran shows as changed next time.
			const stamp = b.inputs && b.inputs.length > 0 ? await stampOf(b.inputs) : undefined;
			built.set(m.name, {key, bundle: b, ...(stamp !== undefined && {stamp})});
			return b;
		})().finally(() => building.delete(m.name));
		building.set(m.name, job);
		return job;
	};

	const list: ChannelHandler = (m, session) => {
		only(m, ['t', 'id']);
		if (typeof m.id !== 'string' || !ID.test(m.id)) throw new ProtocolError('bad modules');
		const id = m.id;
		void (async () => {
			const mods = await deps.modules();
			for (const name of built.keys()) if (!mods.some(x => x.name === name && x.ui !== undefined)) built.delete(name);
			// Built side by side: a list waits for the slowest module, not for all of them in turn.
			const out = await Promise.all(
				mods.map(async (mod): Promise<object> => {
					if (mod.ui === undefined) return {name: mod.name, version: mod.version};
					try {
						const b = await build(mod);
						return {name: mod.name, version: mod.version, ui: {sha256: b.sha256, size: b.size}};
					} catch (err) {
						deps.log.warn('module ui not bundled', {module: mod.name, error: errorText(err)});
						return {name: mod.name, version: mod.version, uiError: errorText(err)};
					}
				}),
			);
			session.send({t: 'modules.list', id, modules: out});
		})().catch(err => session.send({t: 'error', id, code: 'failed', message: errorText(err)}));
	};

	const send = (m: Message, session: LinkSession): void => {
		only(m, ['t', 'id', 'name', 'sha256']);
		if (typeof m.id !== 'string' || !ID.test(m.id) || typeof m.name !== 'string' || !NAME.test(m.name) || typeof m.sha256 !== 'string' || !HASH.test(m.sha256)) {
			throw new ProtocolError('bad bundle');
		}
		const {id, name, sha256} = m as unknown as {id: string; name: string; sha256: string};
		void (async () => {
			let b = built.get(name)?.bundle;
			if (b?.sha256 !== sha256) {
				const mod = (await deps.modules()).find(x => x.name === name && x.ui !== undefined);
				b = mod ? await build(mod) : undefined;
			}
			if (!b || b.sha256 !== sha256) {
				session.send({t: 'error', id, code: 'not_found', message: `module "${name}" has no ui bundle with that hash; list the modules again`});
				return;
			}
			const raw = Buffer.from(b.code);
			const n = Math.max(1, Math.ceil(raw.length / PIECE));
			for (let i = 0; i < n; i++) session.send({t: 'data', id, n: i, b64: raw.subarray(i * PIECE, (i + 1) * PIECE).toString('base64'), last: i === n - 1});
			session.send({t: 'bundle.done', id, size: b.size, sha256: b.sha256});
		})().catch(err => session.send({t: 'error', id, code: 'failed', message: errorText(err)}));
	};

	const call: ChannelHandler = (m, session) => {
		only(m, ['t', 'id', 'module', 'op', 'arg']);
		if (typeof m.id !== 'string' || !ID.test(m.id) || typeof m.module !== 'string' || !NAME.test(m.module) || typeof m.op !== 'string' || !OP.test(m.op)) {
			throw new ProtocolError('bad call');
		}
		const {id, module, op} = m as unknown as {id: string; module: string; op: string};
		const reply = (r: {ok: true; value?: unknown} | {ok: false; error: string}): void => void session.send({t: 'call.result', id, ...r});
		const own = calls.get(module);
		const handler = own && Object.hasOwn(own, op) ? own[op] : undefined;
		if (typeof handler !== 'function') return reply({ok: false, error: `module "${module}" has no call "${op}"`});
		const busy = pending.get(session.device) ?? 0;
		if (busy >= MAX_CALLS) return reply({ok: false, error: `at most ${MAX_CALLS} calls wait at once`});
		pending.set(session.device, busy + 1);
		const started = Date.now();
		void Promise.resolve()
			.then(() => handler(m.arg))
			.then(
				value => {
					if (value !== undefined && Buffer.byteLength(JSON.stringify(value) ?? '') > CALL_BYTES) throw new Error(`the answer of "${op}" is over ${CALL_BYTES} bytes`);
					reply(value === undefined ? {ok: true} : {ok: true, value});
					deps.log.info('module ui call', {module, op, ms: Date.now() - started, status: 'ok'});
				},
			)
			.catch(err => {
				reply({ok: false, error: errorText(err)});
				deps.log.info('module ui call', {module, op, ms: Date.now() - started, status: 'error'});
			})
			.finally(() => pending.set(session.device, (pending.get(session.device) ?? 1) - 1));
	};

	return {
		handlers: {modules: list, bundle: send, call} as Record<string, ChannelHandler>,
		register(module: string, c: UiCalls): void {
			calls.set(module, {...c});
		},
		/** The module's calls leave (its reload): a view's call answers that the module has none until it registers again. */
		unregister(module: string): void {
			calls.delete(module);
		},
	};
}
