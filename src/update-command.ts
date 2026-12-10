import type {Command, Logger} from './api.js';
import {usageError} from './usage-error.js';
import {update as updateModules} from './pm/manager.js';
import {checkUpdates, writeReport, type CheckDeps, type UpdateReport} from './updates.js';

export type UpdateCommandDeps = {
	stateDir: string;
	/** The checkouts to look in, as for the start check (known only once the build info is read). */
	checkouts: () => string[];
	log: Logger;
	/** Starts the service again so it loads the new modules; throws when there is no service to restart. */
	restartService?: () => Promise<void> | void;
	check?: (deps: CheckDeps) => Promise<UpdateReport>;
	updateModules?: (names: string[], log: (line: string) => void) => Promise<void>;
};

const describe = (r: UpdateReport): string[] => [
	...(r.yenapi ? [`yenapi: new commits on ${r.yenapi.branch}`] : []),
	...r.modules.map(m => `${m.name}: ${m.from} → ${m.to}`),
];

export function createUpdateCommand(deps: UpdateCommandDeps): Command {
	return {
		name: 'update',
		description: 'Update yenapi and its modules to their latest versions',
		usage: 'update [--check] [--yenapi-only]',
		options: [
			{name: '--check', description: 'Only show what is new'},
			{name: '--yenapi-only', description: 'Only yenapi itself; the modules are neither checked nor updated'},
		],
		notes: [
			'Looks for updates now, updates the modules that have a newer version (as mod update does), then restarts the yenapi service so it loads them.',
			'yenapi itself is updated on the server: ./yenapi update pulls the new commits, builds the image and recreates the container (background chats stop).',
			'--yenapi-only skips the modules: only yenapi itself is checked.',
			'After the service starts it looks for updates once a day by itself (YENA_UPDATE_CHECK=off turns that off).',
		],
		agent: 'confirm',
		run: async (args, ctx) => {
			const flags = new Set(args);
			if (flags.size !== args.length || [...flags].some(a => a !== '--check' && a !== '--yenapi-only')) throw usageError('Usage: update [--check] [--yenapi-only]');
			const checkOnly = flags.has('--check');
			const yenapiOnly = flags.has('--yenapi-only');
			ctx.print(yenapiOnly ? 'Looking for updates of yenapi…' : 'Looking for updates…');
			const r = await (deps.check ?? checkUpdates)({checkouts: deps.checkouts(), log: deps.log, ...(yenapiOnly && {modules: async () => []})});
			// A yenapi-only check knows nothing new about the modules, so the cached report keeps what it had for them.
			if (!yenapiOnly) await writeReport(deps.stateDir, r).catch(() => {});
			const failedNote = r.failed > 0 ? ` (${r.failed} could not be checked; see the log)` : '';
			const news = describe(r);
			if (news.length === 0) return ctx.print(`${yenapiOnly ? 'yenapi is' : 'yenapi and its modules are'} up to date${failedNote}`);
			ctx.print(news.join('\n') + failedNote);
			if (checkOnly) return ctx.print('Run update to install them.');
			if (r.modules.length > 0) {
				await (deps.updateModules ?? updateModules)(
					r.modules.map(m => m.name),
					line => ctx.print(line),
				);
			}
			// The modules are on disk now; a fresh report keeps the start notice from offering them again.
			if (!yenapiOnly) await writeReport(deps.stateDir, {...r, modules: []}).catch(() => {});
			if (r.yenapi) ctx.print('To update yenapi itself, run ./yenapi update on the server.');
			if (r.modules.length === 0) return;
			if (!deps.restartService) return ctx.print('Restart the yenapi service (./yenapi restart) to use the new modules.');
			ctx.print('Restarting the yenapi service to load the new modules…');
			await deps.restartService();
		},
	};
}
