import type {Logger, ServerRequestInfo, UpgradeHandler} from '../api.js';
import {handshake, type Authenticated} from './handshake.js';
import type {Pairings} from './pairing.js';
import type {LinkStore} from './store.js';
import {upgradeHandler} from '../kit/ws/http.js';
import {RateGate} from '../kit/ws/rate.js';
import type {WsConnection} from '../kit/ws/socket.js';
import {LIMITS} from './limits.js';

export const LINK_PATH = '/ui';

export type LinkEndpointDeps = {
	store: LinkStore;
	pairings: Pairings;
	log: Logger;
	clientAddress: (req: ServerRequestInfo) => string;
	/** Takes over an authenticated connection (the session); a truthy result means its hello was valid. */
	onAuthenticated: (auth: Authenticated, ws: WsConnection) => unknown;
	gate?: RateGate;
};

export type LinkEndpoint = {handle: UpgradeHandler; gate: RateGate};

/** /ui on the host's web server: upgrade checks and the rate gate, then the Noise handshake. */
export function createLinkEndpoint(deps: LinkEndpointDeps): LinkEndpoint {
	const gate = deps.gate ?? new RateGate(LIMITS);
	const onSocket = (ws: WsConnection): void => {
		void handshake(ws, {store: deps.store, pairings: deps.pairings, gate, log: deps.log}).then(auth => {
			if (!auth) return;
			// Only a connection that also sent a valid hello earns its IP the trusted slots: a replayed first
			// handshake message completes the handshake but can never send one.
			Promise.resolve()
				.then(() => deps.onAuthenticated(auth, ws))
				.then(
					ok => {
						if (ok) gate.trust(ws.remote);
					},
					err => {
						deps.log.warn('link session failed to start', {device: auth.device, err});
						ws.close(1011);
					},
				);
		});
	};
	const handle = upgradeHandler({path: LINK_PATH, gate, clientAddress: deps.clientAddress, limits: LIMITS, onSocket});
	return {handle, gate};
}
