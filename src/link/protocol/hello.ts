import {protocolName} from '../../kit/noise/handshake-state.js';

export const PAIR_PROTOCOL = protocolName('XXpsk3', 'AESGCM');
export const CONNECT_PROTOCOL = protocolName('IK', 'AESGCM');
export const MAGIC = Buffer.from('YLK1', 'ascii');
export const PROLOGUE_PREFIX = Buffer.from('yena-link/1\n', 'ascii');
export const MODE_PAIR = 1;
export const MODE_CONNECT = 2;
/** The protocol versions this side speaks. */
export const VERSION_MIN = 1;
export const VERSION_MAX = 1;

export type Hello = {min: number; max: number; bytes: Buffer} & ({mode: 'pair'; id: Buffer} | {mode: 'connect'});

/** `YLK1` | lowest version | highest version | mode (0x01 + 8-byte pairing id, or 0x02). */
export function parseHello(b: Uint8Array): Hello | undefined {
	const bytes = Buffer.from(b);
	if (bytes.length < 7 || !bytes.subarray(0, 4).equals(MAGIC)) return undefined;
	const min = bytes[4] as number;
	const max = bytes[5] as number;
	if (min === 0 || min > max) return undefined;
	if (bytes[6] === MODE_PAIR && bytes.length === 15) return {min, max, mode: 'pair', id: Buffer.from(bytes.subarray(7)), bytes};
	if (bytes[6] === MODE_CONNECT && bytes.length === 7) return {min, max, mode: 'connect', bytes};
	return undefined;
}

export function buildHello(mode: 'pair' | 'connect', id?: Uint8Array, min = VERSION_MIN, max = VERSION_MAX): Buffer {
	const head = Buffer.concat([MAGIC, Buffer.from([min, max, mode === 'pair' ? MODE_PAIR : MODE_CONNECT])]);
	if (mode === 'connect') return head;
	if (!id || id.length !== 8) throw new Error('a pairing hello needs the 8-byte id');
	return Buffer.concat([head, id]);
}

/** The highest version both sides speak, or undefined. */
export function chooseVersion(h: {min: number; max: number}): number | undefined {
	const v = Math.min(h.max, VERSION_MAX);
	return v >= Math.max(h.min, VERSION_MIN) ? v : undefined;
}

/** The Noise prologue binds the clear hello and the chosen version: changing either on the way fails the handshake. */
export const prologue = (hello: Uint8Array, version: number): Buffer => Buffer.concat([PROLOGUE_PREFIX, hello, Buffer.from([version])]);
