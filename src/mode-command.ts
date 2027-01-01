import path from 'node:path';
import type {Command, Setting, SettingsTab, Subcommand} from './api.js';
import {checkDevRoot, compareDevRoot, readMode, runningMode, writeMode, type ModeState, type RootMode, type Running} from './mode.js';
import {usageError} from './usage-error.js';

export type ModeCommandOptions = {
	stateDir: string;
	codeRoot: string;
	writable: boolean;
	/** The modules that run now: a working copy without one of them is refused. */
	modules?: () => Promise<Running[]>;
	extraSettings?: () => Setting[];
};

const subcommands: Subcommand[] = [
	{name: 'show', usage: 'mode show', description: 'Show where yena starts from and where it runs now', agent: 'safe'},
	{name: 'image', usage: 'mode image', description: 'Start from the image (/app) from the next start on', agent: 'confirm'},
	{
		name: 'dev',
		usage: 'mode dev [path] [--without]',
		description: 'Start from a working copy of the repo from the next start on',
		args: [{name: 'path', description: 'The working copy (default /workplace/yenapi)'}],
		options: [{name: '--without', description: 'Also when modules that run now would be missing'}],
		agent: 'confirm',
	},
];

const NEXT_START = 'Takes effect on the next start (restart).';
const USAGE = 'mode [subcommand]';

export async function createModeCommand(opts: ModeCommandOptions): Promise<Command> {
	let state: ModeState = await readMode(opts.stateDir);
	const running = (): RootMode => runningMode(opts.codeRoot, state);
	const where = (mode: RootMode, s: ModeState) => (mode === 'dev' ? `dev (${s.devRoot})` : 'image');

	const save = async (mode: RootMode, devRoot = state.devRoot, without = false): Promise<string[]> => {
		let older: string[] = [];
		if (!opts.writable) throw new Error('The start mode needs YENA_DATA: it is kept in the host state there');
		if (mode === 'dev') {
			await checkDevRoot(devRoot);
			const diff = await compareDevRoot(devRoot, (await opts.modules?.()) ?? []);
			older = diff.older;
			if (diff.lost.length > 0 && !without) {
				throw new Error(`${devRoot} would run without modules that run now:\n${diff.lost.map(l => `  ${l}`).join('\n')}\nClone or update them in ${path.join(devRoot, 'modules')}, or add --without to go on without them`);
			}
		}
		const next = {mode, devRoot};
		await writeMode(opts.stateDir, next);
		state = next;
		return older;
	};

	const tab = (): SettingsTab => ({
		title: 'Yena',
		settings: [
			{
				key: 'mode',
				label: 'Start from',
				description: `${NEXT_START} Running now: ${running() === 'dev' ? `dev, ${opts.codeRoot}` : `image, ${opts.codeRoot}`}.`,
				options: [
					{value: 'image', label: 'Image', description: 'The built image; it changes only with ./yenapi build'},
					{value: 'dev', label: 'Working copy', description: `${state.devRoot}; falls back to the image when it cannot start`},
				],
				get: () => state.mode,
				set: async value => void (await save(value === 'dev' ? 'dev' : 'image')),
			},
			...(opts.extraSettings?.() ?? []),
		],
	});

	return {
		name: 'mode',
		description: 'Start yena from the image or from a working copy',
		usage: USAGE,
		args: [{name: 'subcommand', description: 'What to do (none: show)'}],
		subcommands,
		agent: 'confirm',
		get settings() {
			return tab();
		},
		run: async ([sub, ...args], ctx) => {
			const log = ctx.print;
			switch (sub) {
				case undefined:
				case 'show': {
					log(`Start from: ${where(state.mode, state)}`);
					log(`Running now: ${running() === 'dev' ? 'dev' : 'image'} (${opts.codeRoot})`);
					if (state.mode !== running()) log(NEXT_START);
					return;
				}
				case 'image':
				case 'dev': {
					if (sub === 'image' && args.length > 0) throw usageError('mode image takes no arguments');
					const paths = args.filter(a => a !== '--without');
					if (paths.length > 1 || paths[0]?.startsWith('-')) throw usageError('Usage: mode dev [path] [--without]');
					const older = await save(sub, paths[0], paths.length < args.length);
					if (older.length > 0) log(`Older there than what runs now: ${older.join(', ')}`);
					log(`Start from: ${where(state.mode, state)}. ${state.mode === running() ? 'Already running so.' : NEXT_START}`);
					return;
				}
				case 'help':
					return ctx.showHelp ? ctx.showHelp() : log(USAGE);
				default:
					throw usageError(`Unknown subcommand "${sub}". See mode help`);
			}
		},
	};
}
