import type {Logger} from './api.js';

export const RELOAD_STATUS = 75;
/** The app asks the yena script to update yena (pull, build, recreate the container) and then start it again. */
export const UPDATE_STATUS = 76;
export const RELAUNCH_ENV = 'YENA_RELAUNCH';

export function takeRelaunch(env: NodeJS.ProcessEnv): boolean {
	const set = env[RELAUNCH_ENV] === '1';
	delete env[RELAUNCH_ENV];
	return set;
}

export type ReloadOptions = {
	log: Logger;
	setExitCode?: (code: number) => void;
	exit?: (code: number) => void;
	delayMs?: number;
	status?: number;
};

export function createReload(options: ReloadOptions): () => void {
	const {log, setExitCode = code => void (process.exitCode = code), exit = code => process.exit(code), delayMs = 10_000, status = RELOAD_STATUS} = options;
	let requested = false;
	return () => {
		if (requested) return;
		requested = true;
		setExitCode(status);
		log.info(status === RELOAD_STATUS ? 'reload requested' : 'update requested');
		// A handle left open must not hang a reload.
		setTimeout(() => exit(status), delayMs).unref();
	};
}
