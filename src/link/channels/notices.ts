import type {Logger} from '../../api.js';
import type {LinkSession} from '../session.js';

// As core's console cuts an alert: a notice is one short line and a hint.
const TEXT_CHARS = 300;

/** `needs`: work waits for the user, so an app shows it on the desktop too. */
export type Notice = {text: string; detail?: string; needs?: true};

/** Emitted when an app starts, with `{add(notice)}`: a module adds what the user has to know then. */
export const ALERTS_TOPIC = 'yena.alerts';

/** A notice from an event payload (`{text, detail?}`), cut to size; undefined when it carries no text. */
export function noticeOf(payload: unknown): Notice | undefined {
	const p = payload as {text?: unknown; detail?: unknown; needs?: unknown} | null | undefined;
	if (typeof p?.text !== 'string' || p.text.trim() === '') return undefined;
	const detail = typeof p.detail === 'string' && p.detail.trim() !== '' ? p.detail.slice(0, TEXT_CHARS) : undefined;
	return {text: p.text.slice(0, TEXT_CHARS), ...(detail !== undefined && {detail}), ...(p.needs === true && {needs: true})};
}

export type NoticesDeps = {
	/** Every device's session the link holds now. */
	sessions: () => Iterable<LinkSession>;
	log: Logger;
};

/**
 * What the monolith's console showed on its own (updates offered at its start, notices while it ran), for the yena
 * apps: `{"t":"notice","text","detail"?,"needs"?:true,"alert"?:true}`. Alerts go to an app when it starts (a session it did not
 * resume); notices to every app connected (or whose session is kept) at the time.
 */
export function createNotices(deps: NoticesDeps) {
	let alerts: Notice[] = [];
	let ask: ((add: (alert: unknown) => void) => void) | undefined;
	const send = (session: LinkSession, n: Notice, alert: boolean): void => {
		try {
			session.send({t: 'notice', text: n.text, ...(n.detail !== undefined && {detail: n.detail}), ...(n.needs && {needs: true}), ...(alert && {alert: true})});
		} catch (err) {
			deps.log.warn('link notice not sent', {device: session.device, err});
		}
	};
	return {
		/** The alerts an app gets when it starts (the latest update report). */
		setAlerts(next: readonly unknown[]): void {
			alerts = next.map(noticeOf).filter((n): n is Notice => n !== undefined);
		},
		/** Has the modules add their alerts, each time an app starts. */
		setAsk(next: typeof ask): void {
			ask = next;
		},
		/** A notice for every app now. */
		notice(payload: unknown): void {
			const n = noticeOf(payload);
			if (!n) return;
			for (const s of deps.sessions()) send(s, n, false);
		},
		/** A new session: an app that just started gets the alerts. */
		onFresh(session: LinkSession, started: boolean): void {
			if (!started) return;
			for (const n of alerts) send(session, n, true);
			ask?.((alert: unknown) => {
				const n = noticeOf(alert);
				if (n) send(session, n, true);
			});
		},
	};
}
