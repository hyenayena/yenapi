import type {Command} from './api.js';
import {usageError} from './usage-error.js';

export type RestartDeps = {
	/** Starts yena apart as it is on disk now; throws when it does not start. */
	check: () => Promise<void>;
	restart: () => Promise<void>;
};

/** `restart`: the service starts again and reads its code, its modules and the start mode anew. */
export function createRestartCommand(deps: RestartDeps): Command {
	return {
		name: 'restart',
		description: 'Start the yenapi service again: its code, its modules and the start mode are read anew',
		usage: 'restart',
		notes: [
			'Needed after mode, and in dev mode after changes of yenapi itself or of core; mod install, update and reload bring other modules in without it.',
			'yena is started apart first; when that fails nothing is restarted.',
			'Open chats come back by themselves and a turn that was cut off goes on; running commands end.',
			'The container stays. ./yenapi restart on the server restarts that.',
		],
		agent: 'confirm',
		async run(args, ctx) {
			if (args.length > 0) throw usageError('Usage: restart');
			try {
				await deps.check();
			} catch (error) {
				throw new Error(`Not restarted, yena would not start now: ${(error as Error).message}`);
			}
			ctx.print('Restarting the yenapi service…');
			await deps.restart();
		},
	};
}
