import {AsyncLocalStorage} from 'node:async_hooks';
import {randomBytes} from 'node:crypto';

// One action (a console command, a web request, a chat turn) and everything it starts share a trace id, so its records
// can be read together whatever modules wrote them.
const storage = new AsyncLocalStorage<string>();
const ID = /^[0-9a-f]{8}$/;

export const currentTrace = (): string | undefined => storage.getStore();

export const isTrace = (id: unknown): id is string => typeof id === 'string' && ID.test(id);

/** Runs `run` in the trace `id`; without one in the trace already open, or in a new one. `'new'` always starts one. */
export const withTrace = <T>(run: () => T, id?: string): T => {
	const next = isTrace(id) ? id : ((id === 'new' ? undefined : currentTrace()) ?? randomBytes(4).toString('hex'));
	return storage.run(next, run);
};
