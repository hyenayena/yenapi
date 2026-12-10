/** RFC 6455 frames for a server: client frames must be masked; binary only for data; no fragmentation, no extensions. */

export const OP = {continuation: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10} as const;

export type Frame = {op: number; payload: Buffer};
export type ParseResult = {frame: Frame; used: number} | {need: true} | {close: number};

export function parseFrame(buf: Buffer, maxPayload: number): ParseResult {
	if (buf.length < 2) return {need: true};
	const b0 = buf[0] as number;
	const b1 = buf[1] as number;
	const fin = (b0 & 0x80) !== 0;
	const rsv = b0 & 0x70;
	const op = b0 & 0x0f;
	const masked = (b1 & 0x80) !== 0;
	let len = b1 & 0x7f;
	let at = 2;
	if (rsv !== 0 || !masked) return {close: 1002};
	if (op === OP.continuation || (!fin && op < 8)) return {close: 1002};
	if (op === OP.text) return {close: 1003};
	if (![OP.binary, OP.close, OP.ping, OP.pong].includes(op as 2 | 8 | 9 | 10)) return {close: 1002};
	if (op >= 8 && (!fin || len > 125)) return {close: 1002};
	if (len === 126) {
		if (buf.length < 4) return {need: true};
		len = buf.readUInt16BE(2);
		at = 4;
	} else if (len === 127) {
		if (buf.length < 10) return {need: true};
		const big = buf.readBigUInt64BE(2);
		if (big > BigInt(maxPayload)) return {close: 1009};
		len = Number(big);
		at = 10;
	}
	if (len > maxPayload) return {close: 1009};
	if (buf.length < at + 4 + len) return {need: true};
	const mask = buf.subarray(at, at + 4);
	const payload = Buffer.from(buf.subarray(at + 4, at + 4 + len));
	for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] as number) ^ (mask[i & 3] as number);
	return {frame: {op, payload}, used: at + 4 + len};
}

export function buildFrame(op: number, payload: Uint8Array): Buffer {
	const len = payload.length;
	const head = len < 126 ? Buffer.from([0x80 | op, len]) : len < 65_536 ? Buffer.alloc(4) : Buffer.alloc(10);
	if (len >= 126) {
		head[0] = 0x80 | op;
		if (len < 65_536) {
			head[1] = 126;
			head.writeUInt16BE(len, 2);
		} else {
			head[1] = 127;
			head.writeBigUInt64BE(BigInt(len), 2);
		}
	}
	return Buffer.concat([head, payload]);
}

export function closePayload(code: number): Buffer {
	const b = Buffer.alloc(2);
	b.writeUInt16BE(code, 0);
	return b;
}
