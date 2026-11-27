/**
 * The keys that lock a person's connected accounts (D198), with WebCrypto
 * only, so the server, the web app and other clients share one definition.
 * See the wiki's Keys page for what each key is and where it lives.
 */
export { b64url, fromB64url, KeyFormatError, KeyMismatchError, type Bytes } from './bytes.ts';
export {
  approvalStatement,
  contexts,
  deviceKeyFromPrf,
  deviceStatement,
  joinCode,
  PRF_INPUT,
  rotationStatement,
  signInCode,
} from './device.ts';
export {
  isLockedToken,
  lockAccountKey,
  lockToken,
  lockWithCode,
  makeAccountKey,
  openAccountKey,
  openToken,
  openWithCode,
} from './account.ts';
export { rootOf, vouch, vouched, type Root } from './root.ts';
export { formatSecret, makeSecret, parseSecret, SECRET_LENGTH, type Secret } from './secret.ts';
export { openWith, sealTo, x25519FromBytes, type X25519Pair } from './x25519.ts';
