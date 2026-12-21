import { describe, expect, it } from "vitest";
import {
  buildHostedRetrievalProfile,
  buildHostedUserTurnCompanionProfile,
  checkUserTurnCompanion,
  computeRetrievalProfileDigest,
  HOSTED_RETRIEVAL_PROFILE_ID,
  HOSTED_USER_TURN_PROFILE_ID,
  parseRetrievalProfile,
  type RetrievalProfile,
} from "./retrieval-profile";
import { contentAddressedRetrievalProfileIdentity } from "./retrieval-profile-identity";

const WORKSPACE = "pilot-acme01";

// Re-derives a profile's digest after a field change, so a test mutates ONE field and the digest is
// still internally consistent -- otherwise every negative case would be rejected for the digest alone.
function withEmbedding(profile: RetrievalProfile, patch: Partial<RetrievalProfile["embedding"]>): RetrievalProfile {
  const { profileDigest: _drop, ...rest } = profile;
  const next = { ...rest, embedding: { ...profile.embedding, ...patch } };
  return { ...next, profileDigest: computeRetrievalProfileDigest(next) };
}

describe("hosted profile is untouched by the textProjection field", () => {
  it("keeps the pinned digest of bge-m3-cloudflare-v1 (the field is absent, so it is not hashed)", () => {
    const primary = buildHostedRetrievalProfile(WORKSPACE);
    expect(primary.id).toBe(HOSTED_RETRIEVAL_PROFILE_ID);
    expect("textProjection" in primary.embedding).toBe(false);
    // Literal captured by running buildHostedRetrievalProfile("pilot-acme01") against origin/main
    // (df6534ee), i.e. the source as it was BEFORE the textProjection field existed. If this changes, every
    // already-compiled production index stops matching its profile and needs a full recompile.
    expect(primary.profileDigest).toBe(
      "sha256:a5edfba27d521859b4565ebcd9610c5c30999dcde5f8dd8cc778370a7f97f5e6",
    );
  });
});

describe("buildHostedUserTurnCompanionProfile", () => {
  const primary = buildHostedRetrievalProfile(WORKSPACE);
  const companion = buildHostedUserTurnCompanionProfile(WORKSPACE);

  it("has the companion id, the user_turns projection and a self-consistent digest", () => {
    expect(companion.id).toBe(HOSTED_USER_TURN_PROFILE_ID);
    expect(companion.id).toBe("bge-m3-cloudflare-v1-user");
    expect(companion.embedding.textProjection).toBe("user_turns");
    expect(companion.profileDigest).not.toBe(primary.profileDigest);
    expect(() => contentAddressedRetrievalProfileIdentity(companion)).not.toThrow();
  });

  it("embeds into exactly the primary's space", () => {
    const { textProjection: _p, ...embedding } = companion.embedding;
    expect(embedding).toEqual(primary.embedding);
    expect(companion.indexMetric).toBe(primary.indexMetric);
    expect(companion.workspaceKey).toBe(primary.workspaceKey);
  });

  it("has no reranker and only the section view, because it never runs a pipeline of its own", () => {
    expect(companion.reranker).toBeNull();
    expect(companion.views).toEqual(["section"]);
  });

  it("round-trips through the fail-closed parser", () => {
    expect(parseRetrievalProfile(JSON.parse(JSON.stringify(companion)))).toEqual(companion);
  });

  it("is rejected by the parser if the projection is tampered with after the digest was computed", () => {
    const tampered = JSON.parse(JSON.stringify(companion));
    tampered.embedding.textProjection = "full";
    expect(parseRetrievalProfile(tampered)).toBeNull();
  });

  it("rejects an unknown projection name", () => {
    const bad = withEmbedding(companion, { textProjection: "assistant_turns" as never });
    expect(parseRetrievalProfile(JSON.parse(JSON.stringify(bad)))).toBeNull();
  });

  it("is a valid profile id for the database check (^[a-z0-9][a-z0-9-]{0,63}$)", () => {
    expect(companion.id).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/);
  });
});

describe("checkUserTurnCompanion", () => {
  const primary = buildHostedRetrievalProfile(WORKSPACE);
  const companion = buildHostedUserTurnCompanionProfile(WORKSPACE);

  it("accepts the shipped pair", () => {
    expect(checkUserTurnCompanion(primary, companion)).toEqual({ ok: true });
  });

  it("refuses a companion that does not declare the user_turns projection", () => {
    const full = withEmbedding(companion, { textProjection: "full" });
    expect(checkUserTurnCompanion(primary, full)).toMatchObject({ ok: false });
    const undeclared = withEmbedding(companion, { textProjection: undefined });
    expect(checkUserTurnCompanion(primary, undeclared)).toMatchObject({ ok: false });
  });

  it("refuses the primary itself as its own companion", () => {
    expect(checkUserTurnCompanion(primary, primary)).toMatchObject({ ok: false });
  });

  it.each([
    ["provider", { provider: "huggingface" }],
    ["model", { model: "BAAI/bge-m3-other" }],
    ["revision", { revision: "cf-2099-01-01" }],
    ["dimension", { dimension: 768 }],
    ["normalize", { normalize: false }],
    ["queryInstruction", { queryInstruction: "Represent this sentence for searching: " }],
  ] as const)("refuses a companion in a different embedding space (%s)", (_name, patch) => {
    const other = withEmbedding(companion, patch);
    const result = checkUserTurnCompanion(primary, other);
    expect(result).toMatchObject({ ok: false });
    expect((result as { reason: string }).reason).toContain("embedding space");
  });

  it("refuses a companion from another workspace", () => {
    const foreign = buildHostedUserTurnCompanionProfile("pilot-other01");
    expect(checkUserTurnCompanion(primary, foreign)).toMatchObject({ ok: false });
  });

  it("refuses a different distance metric", () => {
    const { profileDigest: _d, ...rest } = companion;
    const l2 = { ...rest, indexMetric: "l2" as const };
    const withDigest = { ...l2, profileDigest: computeRetrievalProfileDigest(l2) };
    expect(checkUserTurnCompanion(primary, withDigest)).toMatchObject({ ok: false });
  });

  it("refuses a companion whose digest does not match its content", () => {
    const forged = { ...companion, profileDigest: `sha256:${"0".repeat(64)}` };
    expect(checkUserTurnCompanion(primary, forged as RetrievalProfile)).toMatchObject({ ok: false });
  });
});
