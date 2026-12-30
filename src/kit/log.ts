import type {Logger} from '../api.js';
import {maskSecrets} from './secrets.js';

/** A logger that writes nowhere, for tests and for code that runs before the host's own is there. It still redacts. */
export const noopLog: Logger = {
	error() {},
	warn() {},
	info() {},
	debug() {},
	child: () => noopLog,
	addRedactor() {},
	redact: maskSecrets,
	trace: run => run(),
	level: () => 'off',
	onLevel: () => () => {},
};
