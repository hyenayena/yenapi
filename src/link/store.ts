import {chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {generateKeyPair, publicOf, Secret} from './noise/primitives.js';
import {LIMITS} from './limits.js';

export const DEVICE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const KEY_FILE = 'server-key.json';
const DEVICES_FILE = 'devices.json';

export type Device = {name: string; pub: string; added: string; lastSeen?: string};

/** The api's static key and the paired devices, in the host's own data (private files, never a symlink). */
export class LinkStore {
	readonly #dir: string;
	#key: {priv: Secret; pub: Buffer} | undefined;

	constructor(dir: string) {
		this.#dir = dir;
	}

	#ensureDir(): void {
		mkdirSync(this.#dir, {recursive: true, mode: 0o700});
		if (!lstatSync(this.#dir).isDirectory()) throw new Error('The link data folder is not a folder');
		chmodSync(this.#dir, 0o700);
	}

	#read(file: string): unknown {
		const full = path.join(this.#dir, file);
		let st;
		try {
			st = lstatSync(full);
		} catch {
			return undefined;
		}
		if (!st.isFile()) throw new Error(`${file} in the link data is not a plain file`);
		return JSON.parse(readFileSync(full, 'utf8')) as unknown;
	}

	#write(file: string, value: unknown): void {
		this.#ensureDir();
		const full = path.join(this.#dir, file);
		const tmp = `${full}.${process.pid}.tmp`;
		// A crash can leave this name behind, and in a container the service often gets the same pid again.
		rmSync(tmp, {force: true});
		writeFileSync(tmp, `${JSON.stringify(value, null, '\t')}\n`, {mode: 0o600, flag: 'wx'});
		renameSync(tmp, full);
	}

	/** The api's static key pair; made on first use. */
	serverKey(): {priv: Secret; pub: Buffer} {
		if (this.#key) return this.#key;
		const raw = this.#read(KEY_FILE) as {v?: unknown; priv?: unknown} | undefined;
		if (raw === undefined) {
			const kp = generateKeyPair();
			this.#write(KEY_FILE, {v: 1, priv: kp.priv.toString('base64')});
			this.#key = {priv: new Secret(kp.priv), pub: kp.pub};
			kp.priv.fill(0);
			return this.#key;
		}
		const priv = typeof raw.priv === 'string' ? Buffer.from(raw.priv, 'base64') : Buffer.alloc(0);
		if (raw.v !== 1 || priv.length !== 32) throw new Error(`${KEY_FILE} in the link data is damaged`);
		this.#key = {priv: new Secret(priv), pub: publicOf(priv)};
		priv.fill(0);
		return this.#key;
	}

	devices(): Device[] {
		const raw = this.#read(DEVICES_FILE) as {v?: unknown; devices?: unknown} | undefined;
		if (raw === undefined) return [];
		if (raw.v !== 1 || !Array.isArray(raw.devices)) throw new Error(`${DEVICES_FILE} in the link data is damaged`);
		return (raw.devices as Device[]).filter(d => typeof d?.name === 'string' && DEVICE_NAME.test(d.name) && typeof d.pub === 'string' && /^[0-9a-f]{64}$/.test(d.pub));
	}

	#save(list: Device[]): void {
		this.#write(DEVICES_FILE, {v: 1, devices: list});
	}

	byKey(pub: Uint8Array): Device | undefined {
		const hex = Buffer.from(pub).toString('hex');
		return this.devices().find(d => d.pub === hex);
	}

	add(name: string, pub: Uint8Array, now = new Date()): Device {
		if (!DEVICE_NAME.test(name)) throw new Error('A device name is 1 to 32 characters: a-z, 0-9 and -');
		const list = this.devices();
		const hex = Buffer.from(pub).toString('hex');
		if (list.some(d => d.name === name)) throw new Error(`A device named ${name} is already paired`);
		if (list.some(d => d.pub === hex)) throw new Error('This device is already paired under another name');
		if (list.length >= LIMITS.devices) throw new Error(`At most ${LIMITS.devices} devices can be paired`);
		const device: Device = {name, pub: hex, added: now.toISOString()};
		this.#save([...list, device]);
		return device;
	}

	remove(name: string): boolean {
		const list = this.devices();
		const next = list.filter(d => d.name !== name);
		if (next.length === list.length) return false;
		this.#save(next);
		return true;
	}

	seen(name: string, now = new Date()): void {
		const list = this.devices();
		const d = list.find(x => x.name === name);
		if (!d) return;
		d.lastSeen = now.toISOString();
		this.#save(list);
	}
}
