/*
  W35-06: the registry of labeller PUBLIC keys the acceptance gate trusts.

  IT SHIPS EMPTY. While it is empty, judgeAcceptance cannot return PASS (or FAIL): every gold manifest is BLOCKED with
  `trusted_key_registry_empty`. That is the intended state of this repository until the owner has a real, rights-cleared,
  human-labelled gold set. To register a labeller: add one entry with the Ed25519 SubjectPublicKeyInfo PEM and its fingerprint
  (sha256 hex of the DER, see fingerprintOfPublicKey), reviewed like any other change. Never put a private key here.

  Rotation: give the new key a new keyId; set `notAfter` on the old entry (manifests signed after it are refused). Revocation:
  set status "revoked" (a revoked entry wins over any other entry of the same keyId, whatever the signing time).
*/

export type TrustedGoldKey = Readonly<{
  keyId: string;
  /** Ed25519 public key, SubjectPublicKeyInfo PEM ("BEGIN PUBLIC KEY"). A private-key PEM is refused. */
  publicKeyPem: string;
  /** sha256 (hex) of the SPKI DER; checked against the PEM before the key is used. */
  fingerprintSha256: string;
  status: "active" | "revoked";
  /** ISO times bounding the signing time this key may vouch for; null = unbounded. */
  notBefore: string | null;
  notAfter: string | null;
}>;

export const TRUSTED_GOLD_KEYS: readonly TrustedGoldKey[] = Object.freeze([]);
