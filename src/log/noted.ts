import type {LogLevel} from '../api.js';
import {hostLog} from './holder.js';

/**
 * For `.catch(noted(what, fallback))`: goes on with the fallback, and says in the log why. A missing file is no news.
 */
export const noted =
	<T>(what: string, fallback: T, level: LogLevel = 'debug') =>
	(err: unknown): T => {
		if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') hostLog()[level](what, {err});
		return fallback;
	};
