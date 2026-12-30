import type {Command, Logger} from '../api.js';
import {withTrace} from './trace.js';

const SLOW_MS = 60_000;
const done = new WeakSet<Command>();

// Only a declared subcommand is named: the other words are the user's.
const subOf = (command: Command, args: readonly string[]): string | undefined => {
	const first = args[0];
	return first !== undefined && (command.subcommands ?? []).some(s => s.name === first) ? first : undefined;
};

/** Every run of the command gets a trace and a record of how it ended. Changes the command itself: lists compare by it. */
export function tracedCommand(command: Command, log: Logger): Command {
	if (done.has(command)) return command;
	const run = command.run;
	const traced: Command['run'] = (args, ctx) =>
		withTrace(async () => {
			const sub = subOf(command, args);
			const fields = {command: command.name, ...(sub !== undefined && {sub}), args: args.length};
			const started = Date.now();
			log.debug('command started', fields);
			const slow = setTimeout(() => log.info('command still running', {...fields, ms: Date.now() - started}), SLOW_MS);
			slow.unref();
			try {
				await run.call(command, args, ctx);
				log.info('command', {...fields, status: 'ok', ms: Date.now() - started});
			} catch (err) {
				// A line typed wrong is the user's to fix, not a failure.
				const {kind, name} = (err ?? {}) as {kind?: unknown; name?: unknown};
				const status = name === 'AbortError' ? 'stopped' : kind !== undefined && kind !== 'failed' ? 'refused' : 'failed';
				log[status === 'failed' ? 'warn' : 'info']('command', {...fields, status, ms: Date.now() - started, err});
				throw err;
			} finally {
				clearTimeout(slow);
			}
		});
	Object.defineProperty(command, 'run', {value: traced, writable: true, configurable: true, enumerable: true});
	done.add(command);
	return command;
}
