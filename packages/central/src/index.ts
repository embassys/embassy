export {
  type AbuseReport,
  type CentralClient,
  CentralError,
  type DeviceRegistration,
  type Federation,
  type InboundVerifier,
  type NonceStore,
  type PeerClient,
  type PeerPins,
  type PushPlatform,
  type RelayedPush,
  type RelayResult,
  REPORT_CATEGORIES,
  type ReportCategory,
  type ReportReceipt,
  type SentMail,
  type Versions,
  type ServerIdentity,
} from './federation.ts';
export { embassysTenantV1, describe, type V1Options } from './v1.ts';
export {
  CONNECT_PATH,
  CONNECT_TOKEN_PATH,
  connectUrl,
  exchangeConnectCode,
  pkce,
  type Connected,
} from './connect.ts';
export {
  CENTRAL_NAME,
  CENTRAL_KEYS_PATH,
  CentralKeys,
  parseCentralKeys,
  verifiesAt,
  verifyCentral,
  type CentralKey,
} from './central-keys.ts';
export {
  Directory,
  fetchHandshake,
  directoryEntry,
  type DirectoryEntry,
  type TenantStatus,
  type Fetch,
  type SharedCache,
} from './directory.ts';
export {
  HANDSHAKE_PATH,
  PROTOCOL,
  HandshakeError,
  origin,
  handshakeDocument,
  parseHandshake,
  DEFAULT_AUTH_PATHS,
  HandshakeV1,
  type AuthPaths,
  type Tenant,
} from './handshake.ts';
export {
  ALG,
  ALG_ML_DSA_65,
  ALGS,
  externalSigningKey,
  generatePrivateText,
  isFederationAlg,
  keyAlg,
  loadPrivate,
  loadPublic,
  keyId,
  type FederationAlg,
  type SigningKey,
} from './keys.ts';
export { validName, parseAddress, formatAddress, type Address } from './names.ts';
export { SignatureError, sign, verify, contentDigest, type Signed } from './signing.ts';

import type { Federation } from './federation.ts';
import { embassysTenantV1, type V1Options } from './v1.ts';

/** The protocols this build speaks, by the name the handshake uses. */
export type ProtocolName = 'embassys-tenant/1';

/** Picks the protocol implementation; the rest of the code only sees `Federation`. */
export function createFederation(protocol: ProtocolName, options: V1Options): Federation {
  switch (protocol) {
    case 'embassys-tenant/1':
      return embassysTenantV1(options);
  }
}
