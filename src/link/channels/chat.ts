import {connect, type Socket} from 'node:net';
import type {Logger} from '../../api.js';
import {ProtocolError, type ChannelHandler, type LinkSession, type Message} from '../session.js';
import {chunks} from './run.js';

/** The chat host's own frame limit (chat's src/host/wire.ts MAX_FRAME). */
export const MAX_LINE = 4 * 1024 * 1024;

export type ChatChannelDeps = {
	/** The chat host's socket in the service folder. */
	socketPath: () => string;
	session: (device: string) => LinkSession | undefined;
	log: Logger;
	connectTo?: (path: string) => Socket;
};

type Tunnel = {socket: Socket; fromUi: string; fromChat: string};

/**
 * The chat channel: a tunnel to the chat host (chat.sock) for one device. The api carries the chat's NDJSON
 * frames unchanged, cut into pieces that fit a message; the chat and the ui check the frames themselves.
 */
export function createChatChannel(deps: ChatChannelDeps) {
	const tunnels = new Map<string, Tunnel>();
	const connectTo = deps.connectTo ?? ((p: string) => connect(p));

	const sendLine = (device: string, line: string): void => {
		const parts = chunks(line);
		parts.forEach((part, i) => deps.session(device)?.send({t: 'chat', line: part, ...(i < parts.length - 1 && {more: true})}));
	};

	const close = (device: string, reason?: string): void => {
		const t = tunnels.get(device);
		if (!t) return;
		tunnels.delete(device);
		t.socket.destroy();
		deps.session(device)?.send({t: 'chat.closed', ...(reason && {reason})});
	};

	const open = (m: Message, session: LinkSession): void => {
		if (Object.keys(m).length !== 1) throw new ProtocolError('bad chat.open');
		const device = session.device;
		const old = tunnels.get(device);
		if (old) {
			tunnels.delete(device);
			old.socket.destroy();
		}
		const socket = connectTo(deps.socketPath());
		const tunnel: Tunnel = {socket, fromUi: '', fromChat: ''};
		tunnels.set(device, tunnel);
		socket.setEncoding('utf8');
		socket.on('data', (d: string) => {
			if (tunnels.get(device) !== tunnel) return;
			tunnel.fromChat += d;
			let nl: number;
			while ((nl = tunnel.fromChat.indexOf('\n')) >= 0) {
				const line = tunnel.fromChat.slice(0, nl);
				tunnel.fromChat = tunnel.fromChat.slice(nl + 1);
				if (line !== '') sendLine(device, line);
			}
			if (tunnel.fromChat.length > MAX_LINE) close(device, 'a chat frame over 4 MiB');
		});
		socket.on('error', err => {
			if (tunnels.get(device) !== tunnel) return;
			deps.log.info('link chat tunnel failed', {device, code: (err as NodeJS.ErrnoException).code ?? 'unknown'});
		});
		socket.on('close', () => {
			if (tunnels.get(device) === tunnel) close(device, 'the chat host closed the connection');
		});
	};

	const frame = (m: Message, session: LinkSession): void => {
		if (Object.keys(m).some(k => k !== 't' && k !== 'line' && k !== 'more') || typeof m.line !== 'string' || (m.more !== undefined && m.more !== true)) throw new ProtocolError('bad chat');
		const t = tunnels.get(session.device);
		// The tunnel may have closed while this frame was on its way (the ui has not seen chat.closed yet): not a
		// protocol error, else a resume would send it again and close the link for ever.
		if (!t) {
			if (m.more !== true) session.send({t: 'chat.closed', reason: 'no chat is open on this connection'});
			return;
		}
		t.fromUi += m.line;
		if (t.fromUi.length > MAX_LINE) {
			close(session.device, 'a chat frame over 4 MiB');
			return;
		}
		if (m.more === true) return;
		if (t.fromUi.includes('\n')) throw new ProtocolError('a newline inside a chat frame');
		t.socket.write(`${t.fromUi}\n`);
		t.fromUi = '';
	};

	const end = (m: Message, session: LinkSession): void => {
		if (Object.keys(m).length !== 1) throw new ProtocolError('bad chat.close');
		const t = tunnels.get(session.device);
		if (!t) return;
		tunnels.delete(session.device);
		t.socket.destroy();
	};

	const handlers: Record<string, ChannelHandler> = {'chat.open': open, chat: frame, 'chat.close': end};
	return {
		handlers,
		/**
		 * A fresh session: the old tunnel ends; the ui opens a new one and gets the chat's snapshot. An app that was here
		 * before (not `started`) is told also when no tunnel is known: this service began after it, and the app's is dead.
		 */
		onFresh(session: LinkSession, started: boolean): void {
			const t = tunnels.get(session.device);
			if (!t && started) return;
			tunnels.delete(session.device);
			t?.socket.destroy();
			session.send({t: 'chat.closed', reason: 'a new link session'});
		},
		/** The secret scanner stopped a chat frame: the tunnel closes (a frame cut out would break the chat's stream). */
		blocked(device: string, pattern: string): void {
			close(device, `the secret scanner stopped a chat frame (${pattern})`);
		},
		forget(device: string): void {
			const t = tunnels.get(device);
			tunnels.delete(device);
			t?.socket.destroy();
		},
	};
}
