import { createHash, createHmac, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as evalModule from "./library-eval";
import { evaluateClassification, type EvalDoc, type EvalPrediction } from "./library-eval";
import * as gateModule from "./library-eval-gate";
import { judgeAcceptance, verifyGoldManifest } from "./library-eval-gate";
import * as manifestModule from "./library-eval-manifest";
import {
  GOLD_SET_REQUIREMENTS, canonicalJson, fingerprintOfPublicKey, goldSigningBytes, type GoldManifest, type GoldManifestBody,
} from "./library-eval-manifest";
import type { TrustedGoldKey } from "./library-eval-trusted-keys";
import { buildSyntheticCorpus, buildSyntheticManifest } from "./library-eval-synthetic";

/*
  The registry the production gate reads is replaced for this file ONLY, by mocking the trusted-keys module itself (a getter over a
  test-local list). No registry-taking function, test hook or environment switch exists in shipped code: see
  library-eval-shipped.test.ts, which runs the gate unmocked and walks its import graph.
*/
const reg = vi.hoisted(() => ({ list: [] as readonly unknown[] }));
vi.mock("./library-eval-trusted-keys", () => ({ get TRUSTED_GOLD_KEYS() { return reg.list; } }));
const withRegistry = <T,>(list: readonly TrustedGoldKey[], run: () => T): T => { reg.list = [...list]; try { return run(); } finally { reg.list = []; } };
const judgeAcceptanceWithRegistry = (input: Parameters<typeof judgeAcceptance>[0], list: readonly TrustedGoldKey[]) => withRegistry(list, () => judgeAcceptance(input));
const verifyGoldManifestWithRegistry = (manifest: GoldManifest, list: readonly TrustedGoldKey[]) => withRegistry(list, () => verifyGoldManifest(manifest));

/*
  The acceptance gate trusts an Ed25519-SIGNED manifest checked against a registry of trusted PUBLIC keys that ships empty.
  Every key below is generated at test time and lives only in a test-local registry object handed to the test-only seam
  (above). The 500 "g-N" documents are fabricated structure that exercises the gate's logic. They are not a gold set.
*/

const sha = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
type Pair = { id: string; privateKey: KeyObject; publicKey: KeyObject; entry: TrustedGoldKey };
const newKey = (id: string, over: Partial<TrustedGoldKey> = {}): Pair => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { id, publicKey, privateKey, entry: { keyId: id, publicKeyPem: publicKey.export({ type: "spki", format: "pem" }) as string,
    fingerprintSha256: fingerprintOfPublicKey(publicKey), status: "active", notBefore: null, notAfter: null, ...over } };
};
const K1 = newKey("labeller-1");
const registry = (...keys: Pair[]): readonly TrustedGoldKey[] => keys.map((k) => k.entry);

const bodyOf = (n = 500, over: Partial<GoldManifestBody> = {}): GoldManifestBody => ({
  schema: "tavonel.gold_manifest.v1", provenance: "human_gold", signerKeyId: "labeller-1", signedAt: "2026-12-01T00:00:00Z",
  labellerInstructions: { ref: "LABELLER_INSTRUCTIONS_V1", sha256: sha("instructions") },
  rights: { cleared: true, referenceId: "RIGHTS-CLEARANCE-0001" },
  strata: { definitionSha256: sha("strata"), minDocsPerStratum: 30, language: ["en", "ko"], domain: ["legal", "finance"] },
  documents: Array.from({ length: n }, (_, i) => ({ id: `g-${i}`, contentSha256: sha(`content-${i}`), language: i % 2 ? "en" : "ko", domain: i % 3 ? "legal" : "finance", gold: ["A"] })),
  agreement: { metric: "krippendorff_alpha", value: 0.82, annotators: 2, docsDoubleLabelled: 100 },
  ...over,
});
/** The signing a labeller's own tooling does; it lives in the test because no signing code or key exists in the repo. */
const signWith = (body: GoldManifestBody, key: Pair = K1): GoldManifest =>
  ({ ...body, signature: { algorithm: "ed25519", keyId: key.id, value: sign(null, goldSigningBytes(body), key.privateKey).toString("base64") } });
const good = (n = 500, over: Partial<GoldManifestBody> = {}) => signWith(bodyOf(n, over));

const evalDocs = (m: GoldManifestBody): EvalDoc[] => m.documents.map((d) => ({ id: d.id, language: d.language, domain: d.domain, gold: d.gold }));
const perfect = (m: GoldManifestBody): EvalPrediction[] => m.documents.map((d) => ({ id: d.id, status: "accepted", labels: d.gold, contentSha256: d.contentSha256 }));
const judge = (manifest: GoldManifest, over: { reg?: readonly TrustedGoldKey[]; docs?: EvalDoc[]; preds?: EvalPrediction[] } = {}) =>
  judgeAcceptanceWithRegistry({ docs: over.docs ?? evalDocs(manifest), preds: over.preds ?? perfect(manifest), manifest }, over.reg ?? registry(K1));
const verify = (manifest: unknown, reg: readonly TrustedGoldKey[] = registry(K1)) => verifyGoldManifestWithRegistry(manifest as GoldManifest, reg);

// the clock the gate reads is injected: signedAt is judged against this "now"
const NOW = "2026-12-15T00:00:00Z";
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(NOW)); });
afterEach(() => vi.useRealTimers());

describe("the repository can never accept a gold set on its own", () => {
  it("with the shipped (empty) registry NOTHING passes, however well formed and however signed", () => {
    const manifests: unknown[] = [good(), signWith(bodyOf(500), newKey("labeller-1")), buildSyntheticManifest(buildSyntheticCorpus(500)), undefined, null, {}];
    for (const manifest of manifests) {
      const out = verifyGoldManifest(manifest as GoldManifest);
      expect(out.ok).toBe(false);
    }
    const g = good();
    const docs = evalDocs(g);
    const out = judgeAcceptance({ docs, preds: perfect(g), manifest: g });
    expect(out).toMatchObject({ verdict: "BLOCKED", reasons: ["trusted_key_registry_empty"] });
  });

  it("the public API takes no key and no registry: extra properties are ignored, and no public module exports a registry-taking function", () => {
    const g = good();
    const docs = evalDocs(g);
    const sneaky = { docs, preds: perfect(g), manifest: g, key: "anything", registry: registry(K1), trustedKeys: registry(K1) } as never;
    expect(judgeAcceptance(sneaky).verdict).toBe("BLOCKED");
    expect(judgeAcceptance.length).toBe(1);
    expect(verifyGoldManifest.length).toBe(1);
    expect(Object.keys(gateModule).sort()).toEqual(["judgeAcceptance", "verifyGoldManifest"]);
    for (const mod of [gateModule, manifestModule, evalModule]) {
      expect(Object.keys(mod).filter((name) => /registry|withkey|seal|sign(?!ingBytes)|hmac|secret|private/i.test(name))).toEqual([]);
    }
  });

  it("no private key or signing helper exists in the module that holds the registry or the manifest definitions", () => {
    expect(Object.keys(manifestModule).sort()).toEqual(["GOLD_MANIFEST_SCHEMA", "GOLD_SET_REQUIREMENTS", "canonicalJson", "fingerprintOfPublicKey", "goldSigningBytes"]);
  });
});

describe("one snapshot: what is verified is what is judged", () => {
  const forgedDocs = (m: GoldManifest) => m.documents.map((d, i) => (i === 0 ? { ...d, gold: ["B"] } : d));

  it("a getter that is honest on its first read and forged afterwards cannot swap the documents after verification", () => {
    const g = good();
    let reads = 0;
    const m = { ...g } as GoldManifest;
    Object.defineProperty(m, "documents", { enumerable: true, get: () => { reads += 1; return reads === 1 ? g.documents : forgedDocs(g); } });
    const out = judge(m, { docs: evalDocs(g), preds: perfect(g) }); // built from the honest copy, not through the getter
    expect(out.verdict).toBe("PASS");
    expect(reads).toBe(1);
    reads = 0;
    expect(verify(m)).toEqual({ ok: true, reasons: [] });
    expect(reads).toBe(1);
  });

  it("a Proxy whose answers change after the first read is read once, and the judged value is the verified value", () => {
    const g = good();
    let reads = 0;
    const m = new Proxy(g, { get: (target, key, receiver) => { if (key === "strata") reads += 1; return reads > 1 && key === "strata" ? { ...target.strata, minDocsPerStratum: 1 } : Reflect.get(target, key, receiver); } });
    expect(judge(m, { docs: evalDocs(g), preds: perfect(g) }).verdict).toBe("PASS");
    expect(reads).toBe(1);
  });

  it("a field that exists only on the prototype is not part of the manifest: it is neither signed nor judged", () => {
    const g = good();
    const { documents, ...own } = g;
    const m = Object.assign(Object.create({ documents }), own) as GoldManifest;
    expect(verify(m).ok).toBe(false);
    expect(judge(m).verdict).toBe("BLOCKED");
  });
});

describe("canonical bytes", () => {
  it("do not depend on key order and change with any content change", () => {
    const body = bodyOf(40);
    const reordered = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(body).reverse())));
    expect(canonicalJson(body)).toBe(canonicalJson(reordered));
    expect(goldSigningBytes(reordered).equals(goldSigningBytes(body))).toBe(true);
    expect(goldSigningBytes(bodyOf(41)).equals(goldSigningBytes(body))).toBe(false);
  });
});

describe("signature verification against a registered public key", () => {
  it("accepts a well-formed signed manifest", () => {
    expect(verify(good())).toEqual({ ok: true, reasons: [] });
  });

  it("any edit after signing is refused for its signature alone: label, provenance, rights, signer, time, signature bytes", () => {
    const m = good();
    const edits: ((x: GoldManifest) => GoldManifest)[] = [
      (x) => ({ ...x, documents: x.documents.map((d, i) => (i === 0 ? { ...d, gold: ["B"] } : d)) }),
      (x) => ({ ...x, provenance: "synthetic" }),
      (x) => ({ ...x, rights: { ...x.rights, referenceId: "x" } }),
      (x) => ({ ...x, signedAt: "2026-12-02T00:00:00Z" }),
      (x) => ({ ...x, signerKeyId: "labeller-2" }),
      (x) => ({ ...x, extra: "field" } as GoldManifest),
      (x) => ({ ...x, signature: { ...x.signature!, value: x.signature!.value.slice(0, -4) + (x.signature!.value.endsWith("AAAA") ? "BBBB" : "AAAA") } }),
      (x) => ({ ...x, signature: { ...x.signature!, value: x.signature!.value.slice(4) } }),
      (x) => ({ ...x, signature: { ...x.signature!, value: "not base64 !!" } }),
      (x) => ({ ...x, signature: { ...x.signature!, value: "" } }),
    ];
    for (const edit of edits) expect(verify(edit(m))).toEqual({ ok: false, reasons: ["manifest_signature_invalid"] });
    // a valid signature of ANOTHER manifest, moved onto this one
    const other = good(499);
    expect(verify({ ...m, signature: other.signature })).toEqual({ ok: false, reasons: ["manifest_signature_invalid"] });
  });

  it("a signature over different canonical bytes is refused: unsorted JSON, a body without the signer, extra whitespace", () => {
    const body = bodyOf();
    const wrongBytes = [Buffer.from(JSON.stringify(body)), goldSigningBytes({ ...body, signerKeyId: "x" }), Buffer.from(canonicalJson(body) + " "),
      Buffer.from(canonicalJson({ ...body, signature: null }))];
    for (const bytes of wrongBytes) {
      const m: GoldManifest = { ...body, signature: { algorithm: "ed25519", keyId: "labeller-1", value: sign(null, bytes, K1.privateKey).toString("base64") } };
      expect(verify(m).reasons).toEqual(["manifest_signature_invalid"]);
    }
  });

  it("a key that is not in the registry, and look-alike key ids, are untrusted", () => {
    const stranger = newKey("labeller-9");
    expect(verify(signWith(bodyOf(500, { signerKeyId: "labeller-9" }), stranger)).reasons).toEqual(["signing_key_untrusted"]);
    for (const id of [" labeller-1", "labeller-1 ", "LABELLER-1", "labeller-1​", "labeller‑one", ""]) {
      const body = bodyOf(500, { signerKeyId: id });
      expect(verify({ ...signWith(body), signature: { algorithm: "ed25519", keyId: id, value: sign(null, goldSigningBytes(body), K1.privateKey).toString("base64") } }).reasons)
        .toEqual(["signing_key_untrusted"]);
    }
  });

  it("an attacker's own key signing under a trusted key id fails: the registry's public key decides", () => {
    const attacker = newKey("labeller-1");
    expect(verify(signWith(bodyOf(), attacker)).reasons).toEqual(["manifest_signature_invalid"]);
  });

  it("the signature must name the key the body names", () => {
    const m = good();
    expect(verify({ ...m, signature: { ...m.signature!, keyId: "labeller-2" } }, registry(K1, newKey("labeller-2"))).reasons).toEqual(["manifest_signature_invalid"]);
  });

  it("symmetric seals and key reuse are refused: HMAC under any repo key or the public key itself, and the old seal field", () => {
    const body = bodyOf();
    const bytes = goldSigningBytes(body);
    const repoKeys = ["test-only-key-not-a-secret", "tavonel-w35-06-synthetic-fixture-key-not-a-secret", " tavonel-w35-06-synthetic-fixture-key-not-a-secret",
      "TAVONEL-W35-06-SYNTHETIC-FIXTURE-KEY-NOT-A-SECRET", "tavonel-w35-06-synthetic-fixture-key-not-a-secretx", "attacker-key-123", K1.entry.publicKeyPem, fingerprintOfPublicKey(K1.publicKey)];
    for (const secret of repoKeys) {
      const mac = createHmac("sha256", secret).update(bytes).digest();
      for (const algorithm of ["hmac-sha256", "HS256", "ed25519"]) {
        for (const value of [mac.toString("base64"), mac.toString("hex"), `hmac-sha256:${mac.toString("hex")}`, Buffer.concat([mac, mac]).toString("base64")]) {
          const out = verify({ ...body, signature: { algorithm, keyId: "labeller-1", value } });
          expect(out.ok).toBe(false);
          expect(out.reasons).toEqual([algorithm === "ed25519" ? "manifest_signature_invalid" : "signature_algorithm_unsupported"]);
        }
      }
      expect(verify({ ...body, seal: `hmac-sha256:${createHmac("sha256", secret).update(canonicalJson(body)).digest("hex")}` }).reasons).toEqual(["manifest_unsigned"]);
    }
  });

  it("two active entries for one key id are not trusted, identical or not", () => {
    const m = good();
    expect(verify(m, [K1.entry, K1.entry]).reasons).toEqual(["signing_key_untrusted"]);
    expect(verify(m, [K1.entry, { ...newKey("labeller-1").entry }]).reasons).toEqual(["signing_key_untrusted"]);
  });

  it("the signature must be canonical base64: stray characters that a decoder would skip are refused", () => {
    const m = good();
    const value = m.signature!.value;
    for (const bad of [value + "!", value.slice(0, 10) + "\n" + value.slice(10), " " + value, value + "\n", value.slice(0, 20) + "*" + value.slice(20)]) {
      expect(verify({ ...m, signature: { ...m.signature!, value: bad } }).reasons).toEqual(["manifest_signature_invalid"]);
    }
    expect(verify(m).ok).toBe(true);
  });

  it("an unsigned or malformed signature object is refused", () => {
    const body = bodyOf();
    for (const signature of [null, undefined, "x", 3, [], {}, { algorithm: "ed25519" }, { algorithm: "ed25519", keyId: "labeller-1" }, { keyId: "labeller-1", value: "AAAA" }]) {
      expect(verify({ ...body, signature }).reasons).toEqual(["manifest_unsigned"]);
    }
  });

  it("a revoked key, a key outside its validity window, and a rotated-away key are refused; the new key works", () => {
    const m = good();
    expect(verify(m, [{ ...K1.entry, status: "revoked" }]).reasons).toEqual(["signing_key_revoked"]);
    expect(verify(m, [{ ...K1.entry, notAfter: "2026-11-30T00:00:00Z" }]).reasons).toEqual(["signing_key_outside_validity"]);
    expect(verify(m, [{ ...K1.entry, notBefore: "2026-12-02T00:00:00Z" }]).reasons).toEqual(["signing_key_outside_validity"]);
    expect(verify(m, [{ ...K1.entry, notBefore: "2026-11-01T00:00:00Z", notAfter: "2027-01-01T00:00:00Z" }]).ok).toBe(true);
    expect(verify(m, [{ ...K1.entry, notAfter: "garbage" }]).reasons).toEqual(["signing_key_outside_validity"]);
    expect(verify(good(500, { signedAt: "not a date" }), registry(K1)).reasons).toEqual(["signing_key_outside_validity"]);
    // rotation: old key retired before the signing time, a new key (same labeller, new id) signs
    const K2 = newKey("labeller-1b");
    const rotated = [{ ...K1.entry, notAfter: "2026-06-01T00:00:00Z" }, K2.entry];
    expect(verify(m, rotated).reasons).toEqual(["signing_key_outside_validity"]);
    expect(verify(signWith(bodyOf(500, { signerKeyId: "labeller-1b" }), K2), rotated)).toEqual({ ok: true, reasons: [] });
    // the same key id listed twice, one revoked: the revoked entry wins
    expect(verify(m, [K1.entry, { ...K1.entry, status: "revoked" }]).reasons).toEqual(["signing_key_revoked"]);
  });

  describe("signedAt is signed, and is held against the clock and the revocation time", () => {
    const at = (signedAt: string, over: Partial<TrustedGoldKey> = {}) => verify(good(500, { signedAt }), [{ ...K1.entry, ...over }]);

    it("signedAt is part of the signed bytes: changing it breaks the signature", () => {
      const m = good();
      expect(verify({ ...m, signedAt: "2026-12-02T00:00:00Z" }).reasons).toEqual(["manifest_signature_invalid"]);
      expect(goldSigningBytes(bodyOf(10)).equals(goldSigningBytes(bodyOf(10, { signedAt: "2026-12-02T00:00:00Z" })))).toBe(false);
    });

    it("a time after the clock is refused; a few minutes of skew are tolerated", () => {
      expect(at("2027-06-01T00:00:00Z").reasons).toEqual(["signed_at_in_future"]);
      expect(at("2026-12-15T00:10:00Z").reasons).toEqual(["signed_at_in_future"]);
      expect(at("2026-12-15T00:04:00Z").ok).toBe(true);
      expect(at("2026-12-14T23:59:00Z").ok).toBe(true);
    });

    it("an implausible or non-ISO time is refused", () => {
      for (const t of ["1999-01-01T00:00:00Z", "1970-01-01T00:00:00Z", "2026-12-01", "Dec 1 2026 10:00", "2026-12-01 00:00:00", "0"]) {
        expect(at(t).reasons, t).toEqual(["signed_at_implausible"]);
      }
      expect(at("2026-12-01T09:00:00+09:00").ok).toBe(true);
      expect(at("2026-12-01T00:00:00.250Z").ok).toBe(true);
    });

    it("the clock is the injected one: the same manifest is future-dated until the clock moves", () => {
      const m = good(500, { signedAt: "2026-12-20T00:00:00Z" });
      expect(verify(m).reasons).toEqual(["signed_at_in_future"]);
      vi.setSystemTime(new Date("2026-12-21T00:00:00Z"));
      expect(verify(m).ok).toBe(true);
    });

    it("a key revoked at T cannot vouch for a manifest signed at or after T, and still vouches for an earlier one", () => {
      const revokedAt = "2026-12-10T00:00:00Z";
      expect(at("2026-12-12T00:00:00Z", { revokedAt }).reasons).toEqual(["signing_key_revoked"]);
      expect(at("2026-12-10T00:00:00Z", { revokedAt }).reasons).toEqual(["signing_key_revoked"]);
      expect(at("2026-12-09T23:59:59Z", { revokedAt }).ok).toBe(true);
      expect(at("2026-12-01T00:00:00Z", { revokedAt: "garbage" }).reasons).toEqual(["signing_key_revoked"]);
      expect(at("2026-12-01T00:00:00Z", { revokedAt: null }).ok).toBe(true);
    });

    it("status revoked refuses everything, with or without a revocation time", () => {
      expect(at("2026-12-01T00:00:00Z", { status: "revoked" }).reasons).toEqual(["signing_key_revoked"]);
      expect(at("2026-12-01T00:00:00Z", { status: "revoked", revokedAt: "2027-01-01T00:00:00Z" }).reasons).toEqual(["signing_key_revoked"]);
    });

    it("a claim before the key's validity start is refused; a backdated claim before the revocation is bounded only by status revoked", () => {
      expect(at("2026-05-01T00:00:00Z", { notBefore: "2026-06-01T00:00:00Z" }).reasons).toEqual(["signing_key_outside_validity"]);
      expect(at("2026-12-01T00:00:00Z", { revokedAt: "2026-12-10T00:00:00Z" }).ok).toBe(true);
    });
  });

  it("a registry entry whose fingerprint, key type or PEM is wrong is not trusted", () => {
    const m = good();
    expect(verify(m, [{ ...K1.entry, fingerprintSha256: "0".repeat(64) }]).reasons).toEqual(["trusted_key_fingerprint_mismatch"]);
    expect(verify(m, [{ ...K1.entry, fingerprintSha256: "" }]).reasons).toEqual(["trusted_key_fingerprint_mismatch"]);
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
    expect(verify(m, [{ ...K1.entry, publicKeyPem: rsa.export({ type: "spki", format: "pem" }) as string, fingerprintSha256: fingerprintOfPublicKey(rsa) }]).reasons).toEqual(["trusted_key_invalid"]);
    expect(verify(m, [{ ...K1.entry, publicKeyPem: "-----BEGIN PUBLIC KEY-----\nxx\n-----END PUBLIC KEY-----" }]).reasons).toEqual(["trusted_key_invalid"]);
    expect(verify(m, [{ ...K1.entry, publicKeyPem: "" }]).reasons).toEqual(["trusted_key_invalid"]);
    // a public block followed by a private one in the same entry is refused too
    const both = (K1.entry.publicKeyPem) + (K1.privateKey.export({ type: "pkcs8", format: "pem" }) as string);
    expect(verify(m, [{ ...K1.entry, publicKeyPem: both }]).reasons).toEqual(["trusted_key_invalid"]);
    // a private key pasted into the registry is refused too
    expect(verify(m, [{ ...K1.entry, publicKeyPem: K1.privateKey.export({ type: "pkcs8", format: "pem" }) as string }]).reasons).toEqual(["trusted_key_invalid"]);
  });

  it("the signer named inside the signed bytes must be the key that signed", () => {
    const m = signWith(bodyOf(500, { signerKeyId: "labeller-2" }), K1); // validly signed by labeller-1, but claims labeller-2
    expect(verify(m, registry(K1)).reasons).toEqual(["manifest_signature_invalid"]);
  });

  it("a manifest of another schema, or a non-object, is invalid; adversarial shapes are BLOCKED reasons, not exceptions", () => {
    expect(verify({ ...good(), schema: "other" }).reasons).toEqual(["manifest_schema_invalid"]);
    for (const bad of [null, undefined, "x", 7, []]) expect(verify(bad).reasons).toEqual(["manifest_schema_invalid"]);
    const circular: Record<string, unknown> = { ...good() };
    circular.self = circular;
    expect(verify(circular).ok).toBe(false);
    expect(verify({ ...good(), big: BigInt(1) }).ok).toBe(false);
    expect(verify({ ...good(), documents: [null] }).ok).toBe(false);
    expect(verify(JSON.parse('{"schema":"tavonel.gold_manifest.v1","__proto__":{"x":1}}')).ok).toBe(false);
  });
});

describe("structure of a correctly signed manifest", () => {
  const reasons = (over: Partial<GoldManifestBody>, n = 500) => verify(signWith(bodyOf(n, over))).reasons;
  it("each missing precondition has its own reason", () => {
    expect(reasons({ agreement: null })).toEqual(["agreement_missing"]);
    expect(reasons({ agreement: { metric: "", value: 0.8, annotators: 2, docsDoubleLabelled: 100 } })).toEqual(["agreement_missing"]);
    expect(reasons({ agreement: { metric: "kappa", value: Number.NaN, annotators: 2, docsDoubleLabelled: 100 } })).toEqual(["agreement_missing"]);
    expect(reasons({ agreement: { metric: "kappa", value: 0.8, annotators: 1, docsDoubleLabelled: 100 } })).toEqual(["agreement_missing"]);
    expect(reasons({ agreement: { metric: "kappa", value: 0.8, annotators: 2, docsDoubleLabelled: 0 } })).toEqual(["agreement_missing"]);
    expect(reasons({ agreement: { metric: "kappa", value: 0.8, annotators: 2, docsDoubleLabelled: 501 } })).toEqual(["agreement_missing"]); // more double-labelled than documents
    expect(reasons({ rights: { cleared: false, referenceId: "R-1" } })).toEqual(["sources_not_rights_cleared"]);
    expect(reasons({ rights: { cleared: true, referenceId: "" } })).toEqual(["sources_not_rights_cleared"]);
    expect(reasons({ labellerInstructions: { ref: "I-1", sha256: "not-a-digest" } })).toEqual(["labeller_instructions_missing"]);
    expect(reasons({ labellerInstructions: { ref: "", sha256: sha("i") } })).toEqual(["labeller_instructions_missing"]);
    expect(reasons({ provenance: "synthetic" })).toEqual(["gold_not_human_labelled"]);
    expect(reasons({ strata: { definitionSha256: sha("s"), minDocsPerStratum: 30, language: [], domain: [] } })).toContain("u31_strata_undefined");
    expect(reasons({ strata: { definitionSha256: "x", minDocsPerStratum: 30, language: ["en", "ko"], domain: ["legal", "finance"] } })).toContain("u31_strata_undefined");
    expect(reasons({ strata: { definitionSha256: sha("s"), minDocsPerStratum: 5, language: ["en", "ko"], domain: ["legal", "finance"] } })).toEqual(["stratum_minimum_below_floor"]);
    expect(reasons({}, 499)).toEqual(["gold_set_below_500_distinct_documents"]);
    expect(reasons({}, 0)).toContain("gold_set_below_500_distinct_documents");
  });

  it("the agreement has a floor: a low value, or too few double-labelled documents, is not enough", () => {
    expect(GOLD_SET_REQUIREMENTS).toMatchObject({ agreementMin: 0.67, doubleLabelledShareMin: 0.1 });
    const agree = (value: number, docsDoubleLabelled: number) => reasons({ agreement: { metric: "krippendorff_alpha", value, annotators: 2, docsDoubleLabelled } });
    expect(agree(-1, 100)).toEqual(["agreement_below_floor"]);
    expect(agree(0.669, 100)).toEqual(["agreement_below_floor"]);
    expect(agree(0.67, 100)).toEqual([]);
    expect(agree(0.9, 49)).toEqual(["double_labelled_below_minimum"]);
    expect(agree(0.9, 50)).toEqual([]);
    expect(agree(0.5, 1)).toEqual(["agreement_below_floor", "double_labelled_below_minimum"]);
  });

  it("500 identical ids, or 500 rows over 10 distinct contents, are not 500 documents", () => {
    const same = bodyOf().documents.map((d) => ({ ...d, id: "g-0" }));
    expect(reasons({ documents: same })).toContain("gold_ids_not_unique");
    const few = bodyOf().documents.map((d, i) => ({ ...d, contentSha256: sha(`c-${i % 10}`) }));
    expect(reasons({ documents: few })).toEqual(expect.arrayContaining(["gold_content_not_distinct", "gold_set_below_500_distinct_documents"]));
  });

  it("a stratum with fewer documents than the minimum blocks, and a document outside the declared strata blocks", () => {
    const docs = bodyOf().documents;
    const tiny = [...docs.slice(0, 499), { ...docs[499]!, language: "fr" }];
    const strata = { definitionSha256: sha("strata"), minDocsPerStratum: 30, language: ["en", "ko", "fr"], domain: ["legal", "finance"] };
    expect(reasons({ documents: tiny, strata })).toEqual(["stratum_below_minimum:language:fr"]);
    expect(reasons({ documents: tiny })).toEqual(["document_outside_strata"]);
  });

  it("a malformed document row is refused", () => {
    const docs = bodyOf().documents.map((d, i) => (i === 3 ? { ...d, contentSha256: "nope" } : i === 4 ? { ...d, gold: [] } : d));
    expect(reasons({ documents: docs })).toContain("manifest_document_invalid");
  });
});

describe("judgeAcceptance on a signed manifest from a registered key (test registry only)", () => {
  it("a valid manifest with perfect predictions passes (gate logic only: fabricated structure, ephemeral test key)", () => {
    expect(judge(good())).toMatchObject({ verdict: "PASS", reasons: [] });
  });

  it("nothing the repo can build is accepted: the synthetic corpus and its manifest cannot be signed here", () => {
    for (const n of [500, 5000]) {
      const corpus = buildSyntheticCorpus(n);
      const manifest = buildSyntheticManifest(corpus);
      expect(manifest.provenance).toBe("synthetic");
      expect(manifest.signature).toBeNull();
      const docs = corpus.map(({ id, language, domain, gold }) => ({ id, language, domain, gold }));
      const preds = manifest.documents.map((d) => ({ id: d.id, status: "accepted" as const, labels: d.gold, contentSha256: d.contentSha256 }));
      expect(judgeAcceptanceWithRegistry({ docs, preds, manifest }, registry(K1)).reasons).toEqual(["manifest_unsigned"]);
      expect(judgeAcceptance({ docs, preds, manifest }).reasons).toEqual(["trusted_key_registry_empty"]);
    }
  });

  it("relabelling a synthetic manifest to human_gold, with or without a borrowed or fresh signature, is BLOCKED", () => {
    const corpus = buildSyntheticCorpus(500);
    const synthetic = buildSyntheticManifest(corpus);
    const docs = corpus.map(({ id, language, domain, gold }) => ({ id, language, domain, gold }));
    const relabel = { ...synthetic, provenance: "human_gold" as const, rights: { cleared: true, referenceId: "R" },
      labellerInstructions: { ref: "doc://v1", sha256: sha("x") }, agreement: { metric: "kappa", value: 0.9, annotators: 2, docsDoubleLabelled: 100 } };
    const preds = relabel.documents.map((d) => ({ id: d.id, status: "accepted" as const, labels: d.gold, contentSha256: d.contentSha256 }));
    const run = (manifest: GoldManifest) => judgeAcceptanceWithRegistry({ docs, preds, manifest }, registry(K1));
    expect(run(relabel).verdict).toBe("BLOCKED");
    expect(run({ ...relabel, signature: good().signature }).reasons).toEqual(["manifest_signature_invalid"]);
    expect(run(signWith({ ...relabel, signerKeyId: "labeller-9", signedAt: "2026-12-01T00:00:00Z" } as GoldManifestBody, newKey("labeller-9"))).reasons).toEqual(["signing_key_untrusted"]);
  });

  it("the evaluated documents must be exactly the manifest's: extra, missing or relabelled rows block", () => {
    const m = good();
    const docs = evalDocs(m);
    expect(judge(m, { docs: docs.slice(1) }).reasons).toEqual(["eval_docs_differ_from_manifest"]);
    expect(judge(m, { docs: [...docs, { ...docs[0]!, id: "extra" }] }).reasons).toEqual(["eval_docs_differ_from_manifest"]);
    expect(judge(m, { docs: docs.map((d, i) => (i === 7 ? { ...d, gold: ["B"] } : d)) }).reasons).toEqual(["eval_docs_differ_from_manifest"]);
    expect(judge(m, { docs: docs.map((d, i) => (i === 7 ? { ...d, language: "ko-KR" } : d)) }).reasons).toEqual(["eval_docs_differ_from_manifest"]);
    // same count, every id known to the manifest, but one document twice and another missing
    expect(judge(m, { docs: docs.map((d, i) => (i === 1 ? docs[0]! : d)) }).reasons).toEqual(["eval_docs_differ_from_manifest"]);
  });

  it("predictions are bound to the content they were produced for: no digest, or another digest, blocks", () => {
    const m = good();
    const preds = perfect(m);
    const without = preds.map((p, i) => (i === 3 ? { id: p.id, status: p.status, labels: p.labels } : p));
    expect(judge(m, { preds: without }).reasons).toEqual(["prediction_content_unbound"]);
    const other = preds.map((p, i) => (i === 3 ? { ...p, contentSha256: sha("an older version of the text") } : p));
    expect(judge(m, { preds: other }).reasons).toEqual(["prediction_content_mismatch"]);
    const garbage = preds.map((p, i) => (i === 3 ? { ...p, contentSha256: "not a digest" } : p));
    expect(judge(m, { preds: garbage }).reasons).toEqual(["prediction_content_mismatch"]);
    // an abstention is a prediction too: it must also name the content it abstained on
    const abstain = preds.map((p, i) => (i === 3 ? { id: p.id, status: "unknown" as const, labels: [] } : p));
    expect(judge(m, { preds: abstain }).reasons).toEqual(["prediction_content_unbound"]);
  });

  it("duplicate or extra predictions block; missing predictions are abstentions that fail coverage, not a blocker", () => {
    const m = good();
    const preds = perfect(m);
    expect(judge(m, { preds: [...preds, preds[0]!] }).reasons).toEqual(["duplicate_or_extra_predictions"]);
    expect(judge(m, { preds: [...preds, { id: "ghost", status: "accepted", labels: ["A"], contentSha256: sha("ghost") }] }).reasons).toEqual(["duplicate_or_extra_predictions"]);
    expect(judge(m, { preds: preds.slice(0, 400) })).toMatchObject({ verdict: "FAIL", reasons: ["coverage_below_target"] });
  });

  it("with every precondition met the thresholds decide: F1 >= .90, coverage >= .85 (inclusive), zero critical", () => {
    const m = good();
    const base = perfect(m);
    const run = (make: (i: number) => Pick<EvalPrediction, "status" | "labels">) => judge(m, { preds: base.map((p, i) => ({ ...p, ...make(i) })) });
    const acc = (labels: string[]) => ({ status: "accepted" as const, labels });
    const unc = { status: "uncertain" as const, labels: [] };
    expect(run((i) => (i < 424 ? acc(["A"]) : unc))).toMatchObject({ verdict: "FAIL", reasons: ["coverage_below_target"] });
    expect(run((i) => (i < 425 ? acc(["A"]) : unc)).verdict).toBe("PASS");
    expect(run((i) => (i === 0 ? acc(["B"]) : acc(["A"]))).reasons).toContain("critical_wrong_type_present");
    expect(run((i) => (i < 150 ? acc(["A", "B"]) : acc(["A"]))).reasons).toContain("macro_f1_below_target");
  });

  it("returns the report it judged so the numbers can be read next to the verdict", () => {
    const m = good();
    expect(judge(m).report).toEqual(evaluateClassification(evalDocs(m), perfect(m), { minStratumDocs: 30 }));
  });

  it("a missing or unsigned manifest is BLOCKED, not a crash", () => {
    const docs = evalDocs(bodyOf(10));
    expect(judgeAcceptanceWithRegistry({ docs, preds: [], manifest: undefined as never }, registry(K1)).verdict).toBe("BLOCKED");
    expect(judgeAcceptanceWithRegistry({ docs, preds: [], manifest: bodyOf(10) as never }, registry(K1)).reasons).toEqual(["manifest_unsigned"]);
  });
});
