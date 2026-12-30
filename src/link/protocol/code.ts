import {pairingCodes} from '../../kit/pairing.js';

/** The app link's pairing codes (protocol/README.md § Pairing code); `pub` is this server's key. */
export const linkCodes = pairingCodes({prefix: 'YL1-', domain: 'yena link code v1\0', path: '/ui', name: 'yena link'});

/** The link URL for a web address: http → ws, https → wss, path /ui. */
export const linkUrlOf = (base: string): string => linkCodes.normalizeUrl(base.replace(/^http(s?):\/\//i, (_m, s: string) => `ws${s}://`));
