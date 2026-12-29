import type {Command, CommandContext, LogLevel, LogThreshold, Setting, Subcommand} from './api.js';
import {isThreshold, LEVELS, THRESHOLDS} from './log/config.js';
import type {HostLogger} from './log/logger.js';
import {localTime, problemsOf, readLog, recordText, type LogFilter} from './log/read.js';
import {writeLogSetting} from './log/setting.js';
import {usageError} from './usage-error.js';

export type LogCommandOptions = {
	logger: HostLogger;
	stateDir: string;
	writable: boolean;
};

const USAGE = 'log <subcommand>';
const ECHO_CAP = 64;

const VALUE_DOCS: Record<LogThreshold, string> = {
	error: 'Write only errors',
	warn: 'Write warnings and errors',
	info: 'Write the default records, and the details that led to a failure',
	debug: 'Write detailed records; treat the log as sensitive',
	off: 'Write no log file',
};

const LEVEL_VALUES: readonly LogThreshold[] = [...THRESHOLDS.slice(1), 'off'];

const LAST = 50;
const LAST_MAX = 500;
const PROBLEMS_MAX = 30;
const SINCE = {name: '--since <time>', description: 'Only since then: 30m, 2h, 3d'};
const MODULE = {name: '--module <name>', description: 'Only this module or part of it, as chat or claude.chat'};

const subcommands: Subcommand[] = [
	{
		name: 'problems',
		usage: 'log problems [--since <time>] [--module <name>]',
		description: 'What went wrong: warnings and errors, the same ones counted together',
		options: [SINCE, MODULE],
		notes: ['Start here. The #id at a problem shows everything that led to it: log show --trace <id>.'],
		agent: 'safe',
	},
	{
		name: 'show',
		usage: 'log show [--trace <id>] [--level <level>] [--module <name>] [--since <time>] [--find <text>] [--last <n>]',
		description: 'Show the records of the log, the latest last',
		options: [
			{name: '--trace <id>', description: 'Only one action: all that a command, a request or a chat turn did, in every module'},
			{name: '--level <level>', description: 'Only this level and the more serious ones: error, warn, info, debug'},
			MODULE,
			SINCE,
			{name: '--find <text>', description: 'Only records with this text'},
			{name: '--last <n>', description: `How many (default ${LAST}, at most ${LAST_MAX})`},
		],
		notes: ['Secrets are masked and message texts are left out when a record is written, so the log never holds them.'],
		agent: 'safe',
	},
	{
		name: 'level',
		usage: 'log level [level]',
		description: 'Show the log level, or change it at once',
		args: [{name: 'level', description: 'error, warn, info, debug or off (none: show)', optional: true}],
		agent: 'safe',
		subcommands: LEVEL_VALUES.map(value => ({
			name: value,
			usage: `log level ${value}`,
			description: VALUE_DOCS[value],
			agent: 'confirm' as const,
		})),
	},
];

const clip = (text: string) => (text.length > ECHO_CAP ? `${text.slice(0, ECHO_CAP)}…` : text);

const fixedBy = (logger: HostLogger): string | undefined => {
	const {source, variable} = logger.levelSource();
	return source === 'environment' ? variable : undefined;
};

const describe = (logger: HostLogger): string => {
	const {source, variable} = logger.levelSource();
	const where = source === 'environment' ? `environment: ${variable}` : source;
	return `Log level: ${logger.level()} (${where})`;
};

async function change(opts: LogCommandOptions, value: LogThreshold): Promise<void> {
	const {logger} = opts;
	const variable = fixedBy(logger);
	if (variable) {
		throw new Error(`The log level is set by ${variable} in the environment and cannot be changed here; unset it and restart yena`);
	}
	if (!opts.writable) throw new Error('The log level setting needs YENA_DATA: it is kept in the host state there');
	const previous = logger.level();
	const applied = logger.setLevel(value);
	if (!applied.ok) throw new Error(`Cannot write the log file (${applied.code}); the log level is unchanged`);
	try {
		await writeLogSetting(opts.stateDir, value);
	} catch (err) {
		logger.setLevel(previous);
		throw err;
	}
}

const UNITS = {m: 60_000, h: 3_600_000, d: 86_400_000} as const;

function readOptions(args: readonly string[], allowed: readonly string[]): {filter: LogFilter; last: number} {
	const filter: LogFilter = {};
	let last = LAST;
	for (let i = 0; i < args.length; i += 2) {
		const name = args[i]!;
		const value = args[i + 1];
		if (!allowed.includes(name)) throw usageError(`Unknown option "${clip(name)}". See log help`);
		if (value === undefined) throw usageError(`${name} needs a value`);
		if (name === '--trace') filter.trace = value.replace(/^#/, '');
		else if (name === '--module') filter.module = value;
		else if (name === '--find') filter.find = value;
		else if (name === '--level') {
			if (!(LEVELS as readonly string[]).includes(value)) throw usageError(`Unknown log level "${clip(value)}". Use error, warn, info or debug`);
			filter.level = value as LogLevel;
		} else if (name === '--since') {
			const m = /^([1-9]\d{0,4})([mhd])$/.exec(value);
			if (!m) throw usageError(`--since takes a time as 30m, 2h or 3d, not "${clip(value)}"`);
			filter.since = Date.now() - Number(m[1]) * UNITS[m[2] as keyof typeof UNITS];
		} else {
			last = Number(value);
			if (!Number.isInteger(last) || last < 1 || last > LAST_MAX) throw usageError(`--last takes a number from 1 to ${LAST_MAX}`);
		}
	}
	return {filter, last};
}

async function show(file: string, args: readonly string[], ctx: CommandContext): Promise<void> {
	const {filter, last} = readOptions(args, ['--trace', '--level', '--module', '--since', '--find', '--last']);
	const records = await readLog(file, filter);
	if (records.length === 0) return ctx.print('No records match.');
	if (records.length > last) ctx.print(`${records.length - last} earlier records not shown (--last ${Math.min(records.length, LAST_MAX)}).`);
	for (const r of records.slice(-last)) ctx.print(recordText(r));
}

async function problems(file: string, args: readonly string[], ctx: CommandContext): Promise<void> {
	const {filter} = readOptions(args, ['--module', '--since']);
	const found = problemsOf(await readLog(file, {...filter, level: 'warn'}));
	if (found.length === 0) return ctx.print('No problems in the log.');
	for (const p of found.slice(0, PROBLEMS_MAX)) {
		ctx.print(`${localTime(p.last)} ${p.level} ${p.scope}${p.trace ? ` #${p.trace}` : ''} ${p.msg}${p.reason ? `: ${p.reason.slice(0, 200)}` : ''}${p.count > 1 ? ` (${p.count} times)` : ''}`);
	}
	if (found.length > PROBLEMS_MAX) ctx.print(`${found.length - PROBLEMS_MAX} older kinds not shown; narrow it with --since or --module.`);
}

export function createLogCommand(opts: LogCommandOptions): Command {
	return {
		name: 'log',
		description: 'Search the log of yena, or change what is written to it',
		usage: USAGE,
		args: [{name: 'subcommand', description: 'What to do (none: help)'}],
		subcommands,
		agent: 'safe',
		run: async ([sub, ...rest], ctx) => {
			if (sub === undefined) return ctx.showHelp ? ctx.showHelp() : ctx.print(USAGE);
			if (sub === 'help') return ctx.showHelp ? ctx.showHelp() : ctx.print(USAGE);
			if (sub === 'show' || sub === 'problems') {
				const {file} = opts.logger;
				if (file === '') throw new Error('Logging is off, so there is no log to read (log level info turns it on)');
				return sub === 'show' ? show(file, rest, ctx) : problems(file, rest, ctx);
			}
			if (sub !== 'level') throw usageError(`Unknown subcommand "${clip(sub)}". See log help`);
			const [value, ...extra] = rest;
			if (value === undefined) {
				ctx.print(describe(opts.logger));
				return;
			}
			if (extra.length > 0) throw usageError('log level takes at most one level');
			if (!isThreshold(value)) {
				throw Object.assign(new Error(`Unknown log level "${clip(value)}". Use error, warn, info, debug or off`), {kind: 'invalid' as const});
			}
			await change(opts, value);
			ctx.print(`Log level: ${value}. Applies now; other running yena processes follow on their next start.`);
		},
	};
}

export function logLevelSetting(opts: LogCommandOptions): Setting {
	const variable = fixedBy(opts.logger);
	const reason = `Set by ${variable} in the environment; unset it and restart yena to change it here`;
	return {
		key: 'log-level',
		label: 'Log level',
		description: variable ? reason : 'Applies at once.',
		options: [
			{value: 'error', label: 'error', description: VALUE_DOCS.error},
			{value: 'warn', label: 'warn', description: VALUE_DOCS.warn},
			{value: 'info', label: 'info', description: 'Default; the details too when something fails'},
			{value: 'debug', label: 'debug', description: VALUE_DOCS.debug},
			{value: 'off', label: 'off', description: 'No log file is written'},
		],
		get: () => opts.logger.level(),
		set: async value => {
			if (!isThreshold(value)) throw new Error(`Unknown log level "${clip(value)}"`);
			await change(opts, value);
		},
		...(variable && {readOnly: reason}),
	};
}
