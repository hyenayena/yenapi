/** Limits of the yena link protocol v1 (protocol/README.md) and of the /ui endpoint. */
export const LIMITS = {
	wsMessage: 65_535,
	handshakeMessage: 1024,
	helloMs: 5_000,
	handshakeMs: 10_000,
	appHelloMs: 5_000,
	codeMs: 10 * 60_000,
	pendingCodes: 4,
	devices: 16,
	unauthenticated: 8,
	unauthenticatedPerIp: 2,
	upgradesPerIpPerMinute: 30,
	failedHandshakesPerIp: 5,
	failedWindowMs: 10 * 60_000,
	blockMs: 15 * 60_000,
	// An IP where a ui signed in lately has its own slots: a flood from other IPs cannot keep the user out.
	trustedMs: 30 * 24 * 3600_000,
	trustedIps: 64,
	trackedIps: 10_000,
	pingMs: 30_000,
	silenceMs: 90_000,
	sendQueueBytes: 4 * 1024 * 1024,
} as const;
