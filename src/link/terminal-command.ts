import os from 'node:os';
import type {Command} from '../api.js';
import {usageError} from '../usage-error.js';

/** `terminal`: a shell on the server, shown in the yena app (only a ui's run has a terminal to show it in). */
export function createTerminalCommand(shell = (): string => process.env.SHELL || 'bash'): Command {
	return {
		name: 'terminal',
		description: 'Open a shell on the server in the yena app (exit or Ctrl+D closes it)',
		usage: 'terminal',
		agent: 'deny',
		async run(args, ctx) {
			if (args.length > 0) throw usageError('Usage: terminal');
			if (ctx.caller !== undefined || ctx.confirm !== undefined) throw Object.assign(new Error('"terminal" is only for you, never for an assistant'), {kind: 'failed' as const});
			if (!ctx.terminal) throw Object.assign(new Error('"terminal" works in the yena app connected to this server; here use ./yenapi sh'), {kind: 'failed' as const});
			const exit = await ctx.terminal({command: shell(), args: ['-l'], cwd: os.homedir()});
			if (exit.signal) ctx.print(`The shell ended by ${exit.signal}`);
			else if (exit.code !== undefined && exit.code !== 0) ctx.print(`The shell exited with ${exit.code}`);
		},
	};
}
