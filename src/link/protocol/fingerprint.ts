import {fingerprint as wordsOf} from '../../kit/pairing.js';

/** The six words of the app link, from this server's key and the app's. */
export const fingerprint = (apiPub: Uint8Array, uiPub: Uint8Array): string => wordsOf('yena link fingerprint v1\0', apiPub, uiPub);
