/**
 * External asymmetric signing for the server's own identities: access tokens
 * (`tokens`) and server-to-server federation calls (`federation`).
 *
 * A deployment may pass one `Signer` backed by a cloud KMS (such as AWS KMS)
 * so private signing keys never leave the HSM. Left out, Embassy manages its
 * own keys in storage (Better Auth's `jwks` table for tokens, sealed settings
 * for federation).
 */

/** Which server-owned identity a signing key belongs to. */
export type SigningPurpose = 'tokens' | 'federation';

/** Algorithms Embassy asks a deployment's signer for. */
export type SigningAlgorithm = 'ES512' | 'Ed25519' | 'ML-DSA-65';

/** One asymmetric signing key managed outside Embassy's database. */
export interface ManagedSigningKey {
  /** Key identifier (`kid` in JWS / JWKS headers). */
  readonly id: string;
  readonly alg: SigningAlgorithm;
  /** Public key in JWK form (EC, OKP, or post-quantum JWK). */
  readonly publicKey: JsonWebKey;
  readonly createdAt: Date;
  readonly expiresAt?: Date | undefined;
  /** Signs `message`, returning raw signature bytes (P1363 `r || s` for ECDSA, raw bytes for Ed25519 / ML-DSA). */
  sign(message: Uint8Array): Promise<Uint8Array>;
}

/** One deployment-supplied signing provider covering every server-side purpose. */
export interface Signer {
  /**
   * Active and grace-period keys for verification, JWKS and handshake publication.
   * When `options?.refresh` is set (for example, on an unknown `kid` during
   * multi-replica key rotation), the provider may refresh its key list early.
   */
  keys(
    purpose: SigningPurpose,
    options?: { refresh?: boolean },
  ): Promise<readonly ManagedSigningKey[]>;
  /** Current signing key for `purpose` and `alg`, creating or rotating when due. */
  current(purpose: SigningPurpose, alg: SigningAlgorithm): Promise<ManagedSigningKey>;
}
