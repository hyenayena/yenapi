import type {Command, UiCatalogProvider} from '../../api.js';
import {ProtocolError, type ChannelHandler, type LinkSession, type Message} from '../session.js';

const ID = /^[A-Za-z0-9-]{1,32}$/;
const CHUNK = 48 * 1024;

/** The catalog channel: the commands with their usage, descriptions, arguments and options, in parts that fit a message. */
export function createCatalogChannel(provider: () => UiCatalogProvider | undefined): Record<string, ChannelHandler> {
	const list = (m: Message, session: LinkSession): void => {
		if (Object.keys(m).some(k => k !== 't' && k !== 'id') || typeof m.id !== 'string' || !ID.test(m.id)) throw new ProtocolError('bad catalog');
		const id = m.id;
		const get = provider();
		if (!get) {
			session.send({t: 'catalog.list', id, commands: []});
			return;
		}
		let batch: object[] = [];
		let size = 0;
		const parts: object[][] = [];
		for (const c of get()) {
			const n = Buffer.byteLength(JSON.stringify(c));
			if (n > CHUNK) continue;
			if (size + n > CHUNK) {
				parts.push(batch);
				batch = [];
				size = 0;
			}
			batch.push(c);
			size += n;
		}
		parts.push(batch);
		parts.forEach((commands, i) => session.send({t: 'catalog.list', id, commands, ...(i < parts.length - 1 && {more: true})}));
	};
	return {catalog: list};
}

/**
 * Marks the commands a console runs when it starts (`autostart`, e.g. the chat, which opens at the start as in the
 * monolith's window): the window's own, not the service's (web, doer, scheduler start in the service itself).
 */
export function withAutostart(provider: UiCatalogProvider, commands: readonly Command[]): UiCatalogProvider {
	const starts = (name: unknown): boolean =>
		commands.some(c => {
			try {
				return c.name === name && c.autostart === true && c.service !== true;
			} catch {
				return false;
			}
		});
	return () => provider().map(e => (starts((e as {name?: unknown}).name) ? {...e, autostart: true} : e));
}
