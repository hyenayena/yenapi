import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

/** Where the host keeps the module map it resolves imports with, for `moduleNodeArgs` (the host and a module load separate copies of this code). */
export const MODULE_MAP = Symbol.for('yena.module-map');

/**
 * Node's arguments for a process of its own that runs a module's TypeScript file. It finds other modules and the host's
 * shared code just as this process does, also when the module lives outside the host's folder.
 */
export function moduleNodeArgs(): string[] {
	const map = (globalThis as {[MODULE_MAP]?: () => string | undefined})[MODULE_MAP]?.();
	const args = ['--import', 'tsx'];
	if (map === undefined) return args;
	const hooks = new URL('../pm/child-hooks.ts', import.meta.url);
	if (!existsSync(fileURLToPath(hooks))) return args;
	hooks.search = `?map=${encodeURIComponent(map)}`;
	return [...args, '--import', hooks.href];
}
