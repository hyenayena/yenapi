import type {Command, Logger} from './api.js';
import {usageError} from './usage-error.js';
import {update as updateModules} from './pm/manager.js';
import {checkUpdates, writeReport, type CheckDeps, type UpdateReport} from './updates.js';

export type UpdateCommandDeps = {
	stateDir: string;
	/** The checkouts to look in, as for the start check (known only once the build info is read). */
	checkouts: () => string[];
	log: Logger;
	/**
	 * How this run can end so the yenapi script starts it again (only when started with ./yenapi or ./yenapi start):
	 * updateYenapi exits with 76 (the script pulls, builds, recreates and starts it), reload with 75 (the new modules load).
	 */
	restarts: () => {updateYenapi?: () => void; reload?: () => void};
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
			'Looks for updates now, updates the modules that have a newer version (as mod update does), then restarts yenapi.',
			'When yenapi itself has new commits the app exits and the yenapi script pulls them, builds the image, recreates the container (background chats stop) and starts yenapi again. That needs yenapi started with ./yenapi or ./yenapi start; otherwise run ./yenapi update on the host.',
			'--yenapi-only skips the modules: only yenapi itself is checked and, with new commits, updated.',
			'After the app starts it looks for updates once a day by itself (YENA_UPDATE_CHECK=off turns that off).',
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
			const {updateYenapi, reload} = ctx.headless ? {} : deps.restarts();
			if (r.yenapi) {
				if (updateYenapi) {
					ctx.print('Updating yenapi: the app exits, the yenapi script pulls the new commits, builds the image, recreates the container and starts yenapi again.');
					updateYenapi();
					return ctx.exit();
				}
				ctx.print('To update yenapi itself: exit, then run ./yenapi update on the host.');
				return;
			}
			if (reload) {
				ctx.print('Restarting yenapi to load the new modules…');
				reload();
				return ctx.exit();
			}
			ctx.print('Restart yenapi (reload, or exit and ./yenapi) to use the new modules.');
		},
	};
}
