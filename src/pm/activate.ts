import {hostLog} from '../log/index.js';
import type {Log} from './run.js';

/** How changed modules reach the running service; set by the process that knows it (cli.ts). */
export type Activator = {
	/** Loads the modules again in the running service; throws when one does not load (`strict`: with the user's changes). */
	reload: (names: readonly string[], log: Log, strict?: boolean) => Promise<void>;
	/** Starts yena apart with the modules as they are on disk now; throws when it or one of these does not load. */
	check: (names: readonly string[]) => Promise<void>;
	restart: () => Promise<void> | void;
};

/** A reload that cannot be done live: only a restart of the service brings the modules in. */
export const needsRestart = (message: string): Error => Object.assign(new Error(message), {kind: 'restart' as const});

let activator: Activator | undefined;
export const setActivator = (a: Activator | undefined): void => void (activator = a);

/** `live`: running now. `restart`: the service has to start again. `off`: no service runs, so there is nothing to change. */
export type Activated = 'live' | 'restart' | 'off';

export async function activate(names: readonly string[], log: Log, strict = false): Promise<Activated> {
	if (!activator) return 'off';
	if (names.length === 0) return 'live';
	try {
		await activator.reload(names, log, strict);
		return 'live';
	} catch (err) {
		if ((err as {kind?: unknown}).kind !== 'restart') throw err;
		hostLog().info('modules need a restart', {names, reason: (err as Error).message});
		// Cheaper than a restart that has to go back (pending.ts): the new modules have to start apart first.
		await activator.check(names);
		return 'restart';
	}
}

/** Puts the modules that ran before back to work; the error that led here is the one to tell, so this throws nothing. */
export async function activateOld(names: readonly string[], log: Log, why = 'The new version did not load; going back to the one before.'): Promise<void> {
	log(why);
	try {
		await activator?.reload(names, log);
	} catch (err) {
		// A module that needs a restart was never taken down: the old one still runs.
		if ((err as {kind?: unknown}).kind === 'restart') return;
		hostLog().error('the old modules did not load again', {names, err});
		log(`Warning: ${(err as Error).message}`);
	}
}

export async function restartFor(names: readonly string[], log: Log): Promise<void> {
	log(`Restarting yena's service to load ${names.join(', ')}: these cannot be changed while it runs.`);
	await activator?.restart();
}
