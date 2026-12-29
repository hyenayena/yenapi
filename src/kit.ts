/**
 * The host's shared code: the one host file whose values a module may import (`src/deps/host.ts` in the module), next to
 * the types of `src/api.ts`. Plain Node, no state of its own, so a module's copy and the host's agree.
 */
export {moduleNodeArgs} from './kit/child.js';
export {writeFileAtomic, writeFileAtomicSync, type WriteOptions} from './kit/files.js';
export {noopLog} from './kit/log.js';
export {maskKeys, maskSecrets, scanText, StreamScanner, withoutModelKeys} from './kit/secrets.js';
export {fingerprint, pairingCodes, words, type Pairing, type PairingCodes} from './kit/pairing.js';
export {generateKeyPair, NoiseError, publicOf, Secret} from './kit/noise/primitives.js';
export {HandshakeState, protocolName, type HandshakeOptions} from './kit/noise/handshake-state.js';
export {MAX_PLAINTEXT, REKEY_TEXT, Transport} from './kit/noise/transport.js';
export {buildFrame, OP, parseFrame} from './kit/ws/frames.js';
export {checkUpgrade, upgradeHandler, type UpgradeOptions, type UpgradeRequest} from './kit/ws/http.js';
export {Inbox} from './kit/ws/inbox.js';
export {normalizeIp, RateGate, type RateLimits} from './kit/ws/rate.js';
export {WsConnection, type WsEvents, type WsLimits} from './kit/ws/socket.js';
