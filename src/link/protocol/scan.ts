import {scanText, type StreamScanner} from '../../kit/secrets.js';

/** Terminal streams are not scanned (decision: they carry what the user runs there); acks carry nothing. */
const UNSCANNED = new Set(['term.in', 'term.out', 'ack', 'rekey']);
const STREAMED = ['text', 'line'] as const;

/**
 * Scans one link message: its whole JSON, and its streamed text (`text`, `line`) with a carry-over per run or
 * tunnel, so a secret split between two pieces is still seen. The pattern id of a hit, or undefined.
 */
export function scanMessage(scanner: StreamScanner, dir: 'in' | 'out', m: {t: string; [k: string]: unknown}): string | undefined {
	if (UNSCANNED.has(m.t)) return undefined;
	const whole = scanText(JSON.stringify(m));
	if (whole) return whole;
	const owner = typeof m.id === 'string' ? m.id : m.t;
	for (const f of STREAMED) {
		const v = m[f];
		if (typeof v === 'string') {
			const hit = scanner.scan(`${dir}/${owner}/${f}`, Buffer.from(v));
			if (hit) return hit;
		}
	}
	if (m.t === 'done') for (const d of ['in', 'out']) scanner.forget(`${d}/${owner}/`);
	return undefined;
}
