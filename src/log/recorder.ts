export type Kept = {at: number; trace: string | undefined; scope: string; line: string};

const MAX_LINES = 400;
const MAX_CHARS = 512 * 1024;
// Records with no trace belong to a failure only when they are recent and of the same module.
const LOOSE_MS = 30_000;

/**
 * The records the level leaves out, kept in memory for a while: when something fails they are written after all, so the
 * log shows what led to it without writing every detail all the time.
 */
export function createRecorder(now: () => number = Date.now) {
	let kept: Kept[] = [];
	let chars = 0;
	return {
		keep(entry: Omit<Kept, 'at'>): void {
			kept.push({...entry, at: now()});
			chars += entry.line.length;
			while (kept.length > MAX_LINES || chars > MAX_CHARS) chars -= kept.shift()!.line.length;
		},
		/** Takes out what led to a failure in `scope`: the records of its trace, or the module's recent ones without a trace. */
		take(trace: string | undefined, scope: string): string[] {
			const module = scope.split('.')[0];
			const since = now() - LOOSE_MS;
			const belongs = (e: Kept): boolean =>
				trace !== undefined ? e.trace === trace : e.trace === undefined && e.at >= since && e.scope.split('.')[0] === module;
			const taken = kept.filter(belongs);
			if (taken.length === 0) return [];
			kept = kept.filter(e => !belongs(e));
			chars = kept.reduce((n, e) => n + e.line.length, 0);
			return taken.map(e => e.line);
		},
		clear(): void {
			kept = [];
			chars = 0;
		},
	};
}
