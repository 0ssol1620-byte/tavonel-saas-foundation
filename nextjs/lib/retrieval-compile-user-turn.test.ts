import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compileRetrievalArtifacts } from "./retrieval-compile";
import {
  buildHostedRetrievalProfile,
  buildHostedUserTurnCompanionProfile,
  computeRetrievalProfileDigest,
  HOSTED_USER_TURN_PROFILE_ID,
} from "./retrieval-profile";
import type { CollectionCandidateArtifact } from "./collection-compiler";
import type { EmbedderAdapter } from "./embedder-adapter";

// R1 write side. Same technique as retrieval-compile.test.ts: the REAL orchestrator runs and only the
// network boundary (`fetch` -> PostgREST) is stubbed. The embedder records every batch it is handed, so
// "what text reached the companion embedding" is asserted directly rather than inferred.

const WORKSPACE = "pilot-acme01";
const COLLECTION = "collection-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MANIFEST = `sha256:${"1".repeat(64)}`;
const ACTOR = "11111111-2222-3333-4444-555555555555";
const PRIMARY = buildHostedRetrievalProfile(WORKSPACE);
const COMPANION = buildHostedUserTurnCompanionProfile(WORKSPACE);

const CONVERSATION_TEXT = [
  "user: I adopted a rescue greyhound named Biscuit.",
  "assistant: ASSISTANT-ONLY-MARKER Greyhounds are gentle dogs.",
  "user: He sleeps on the sofa all day.",
  "assistant: ASSISTANT-ONLY-MARKER That is typical.",
].join("\n");

function chunk(id: string, text: string, extra: Record<string, unknown> = {}) {
  return {
    chunkId: id,
    logicalId: `${id}#region-1`,
    sourceId: id,
    sourceVersionId: id.padEnd(64, "c").slice(0, 64).replace(/[^a-f0-9]/g, "c"),
    text,
    pageNumber1: 1,
    bbox1000: [10, 20, 30, 40],
    claimIds: [],
    entityIds: [],
    evidenceId: `evidence-${id}`,
    authority: "informal",
    authorityScore: 0.5,
    ...extra,
  };
}

function artifactFrom(chunks: Array<Record<string, unknown>>): CollectionCandidateArtifact {
  return {
    collectionId: COLLECTION,
    manifestDigest: MANIFEST,
    ontology: { nodes: [], edges: [] },
    package: {
      files: [{
        path: "rag/chunks.jsonl", mediaType: "application/x-ndjson", sizeBytes: 0, sha256: "0".repeat(64),
        content: chunks.map((c) => JSON.stringify(c)).join("\n"),
      }],
    },
  } as unknown as CollectionCandidateArtifact;
}

const conversationArtifact = () => artifactFrom([chunk("conv-1", CONVERSATION_TEXT)]);
const proseArtifact = () => artifactFrom([
  chunk("doc-1", "The notice period is 45 days."),
  chunk("doc-2", "계약 해지 통보 기간은 30일입니다."),
]);

type Call = { url: string; method: string; body: unknown };
let calls: Call[];
let handler: (call: Call) => Response | null;

const respond = (payload: unknown, ok = true) =>
  ({ ok, status: ok ? 200 : 500, json: async () => payload }) as unknown as Response;

beforeEach(() => {
  calls = [];
  handler = () => null;
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_secret_".padEnd(48, "x"));
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const href = typeof url === "string" ? url : url.toString();
    const call: Call = { url: href, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    const override = handler(call);
    if (override) return override;
    if (call.method === "GET" && href.includes("foundation_retrieval_profiles")) {
      // requireExactRetrievalProfile asks for exactly one row whose id it just asked for.
      const id = /[?&]id=eq\.([^&]+)/.exec(href)?.[1];
      return respond([{ id: id ? decodeURIComponent(id) : PRIMARY.id }]);
    }
    return respond([]);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

type EmbedBatch = { texts: string[] };
function recordingEmbedder(opts: { failWhen?: (texts: string[]) => boolean } = {}): { embedder: EmbedderAdapter; batches: EmbedBatch[] } {
  const batches: EmbedBatch[] = [];
  const dimension = PRIMARY.embedding.dimension;
  const receipt = {
    provider: PRIMARY.embedding.provider, model: PRIMARY.embedding.model, revision: PRIMARY.embedding.revision,
    dimension, normalize: true, inputDigest: "sha256:x", outputDigest: "sha256:y", durationMs: 1, timedOut: false,
  };
  const embedder: EmbedderAdapter = {
    identity: () => ({
      provider: PRIMARY.embedding.provider, model: PRIMARY.embedding.model, revision: PRIMARY.embedding.revision,
      dimension, normalize: PRIMARY.embedding.normalize,
    }),
    embedDocuments: async (texts) => {
      batches.push({ texts: [...texts] });
      if (opts.failWhen?.(texts)) {
        return { status: "error" as const, reason: "provider exploded", receipt: { ...receipt, outputDigest: null } };
      }
      return { status: "ok" as const, vectors: texts.map(() => new Array(dimension).fill(0.02)), receipt };
    },
    embedQuery: async () => ({ status: "error" as const, reason: "not used", receipt: { ...receipt, outputDigest: null } }),
  };
  return { embedder, batches };
}

const input = (over: Record<string, unknown> = {}) => ({
  workspaceKey: WORKSPACE, collectionId: COLLECTION, worldManifestDigest: MANIFEST, artifact: conversationArtifact(),
  profile: PRIMARY, actorUserId: ACTOR, embedder: recordingEmbedder().embedder, ...over,
});

const embeddingPosts = (profileId?: string) =>
  calls.filter((c) => c.method === "POST" && c.url.includes("foundation_retrieval_embeddings"))
    .filter((c) => profileId === undefined || (c.body as Array<Record<string, unknown>>).every((r) => r.retrieval_profile_id === profileId));
const embeddingDeletes = () => calls.filter((c) => c.method === "DELETE" && c.url.includes("foundation_retrieval_embeddings"));

// The run id is random and completed_at is the wall clock; replace both so two runs can be compared.
// A digest is returned instead of the text so a mismatch does not print megabytes of vector literals.
function normalizedCalls(list: Call[]) {
  return createHash("sha256")
    .update(JSON.stringify(list).replace(/retrieval-run-[a-f0-9]{32}/g, "RUN").replace(/"completed_at":"[^"]+"/g, '"completed_at":"T"'))
    .digest("hex");
}

describe("R1 compile: default OFF is exactly the old compile", () => {
  it("makes the same requests and embeds the same texts with userTurnProfile absent, null or undefined", async () => {
    const outcomes: Array<{ calls: string; texts: string[]; result: unknown }> = [];
    for (const over of [{}, { userTurnProfile: null }, { userTurnProfile: undefined }]) {
      calls = [];
      const { embedder, batches } = recordingEmbedder();
      const result = await compileRetrievalArtifacts(input({ embedder, ...over }));
      expect(result.ok).toBe(true);
      // No companion profile registration and no companion vectors, checked on the raw requests.
      expect(JSON.stringify(calls)).not.toContain(HOSTED_USER_TURN_PROFILE_ID);
      outcomes.push({
        calls: normalizedCalls(calls),
        texts: batches.flatMap((b) => b.texts),
        result: JSON.parse(JSON.stringify(result, (k, v) => (k === "runId" ? "RUN" : v))),
      });
    }
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(outcomes[2]).toEqual(outcomes[0]);
    // No companion profile registration, no companion vectors, no extra result key.
    expect(Object.keys(outcomes[0].result as object)).not.toContain("userTurnEmbeddingCount");
  });
});

describe("R1 compile: companion on", () => {
  it("embeds ONLY the user's turns for the conversation section unit, under the companion profile id", async () => {
    const { embedder, batches } = recordingEmbedder();
    const result = await compileRetrievalArtifacts(input({ embedder, userTurnProfile: COMPANION }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Primary pass first (all units, full text), then exactly one companion batch.
    const companionBatch = batches[batches.length - 1].texts;
    expect(companionBatch).toEqual(["I adopted a rescue greyhound named Biscuit.\n\nHe sleeps on the sofa all day."]);
    expect(companionBatch.join("\n")).not.toContain("ASSISTANT-ONLY-MARKER");
    expect(batches.slice(0, -1).flatMap((b) => b.texts).some((t) => t.includes("ASSISTANT-ONLY-MARKER"))).toBe(true);

    const posts = embeddingPosts(HOSTED_USER_TURN_PROFILE_ID);
    expect(posts).toHaveLength(1);
    const rows = posts[0].body as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workspace_key: WORKSPACE, retrieval_profile_id: "bge-m3-cloudflare-v1-user", dimension: 1024 });
    expect(result.userTurnEmbeddingCount).toBe(1);
  });

  it("writes the companion vector for the SAME unit id as the primary vector, in the same run", async () => {
    await compileRetrievalArtifacts(input({ userTurnProfile: COMPANION }));
    const primaryRows = embeddingPosts(PRIMARY.id).flatMap((c) => c.body as Array<Record<string, unknown>>);
    const companionRows = embeddingPosts(HOSTED_USER_TURN_PROFILE_ID).flatMap((c) => c.body as Array<Record<string, unknown>>);
    const primaryIds = new Set(primaryRows.map((r) => r.unit_id));
    expect(companionRows.length).toBeGreaterThan(0);
    for (const row of companionRows) expect(primaryIds.has(row.unit_id)).toBe(true);
  });

  it("leaves the primary embeddings and the run's embedding_count exactly as they were", async () => {
    const off = await compileRetrievalArtifacts(input());
    const offPrimary = JSON.stringify(embeddingPosts(PRIMARY.id).map((c) => c.body));
    calls = [];
    const on = await compileRetrievalArtifacts(input({ userTurnProfile: COMPANION }));
    expect(on.ok && off.ok).toBe(true);
    if (!on.ok || !off.ok) return;
    expect(on.embeddingCount).toBe(off.embeddingCount);
    expect(on.unitCount).toBe(off.unitCount);
    expect(JSON.stringify(embeddingPosts(PRIMARY.id).map((c) => c.body))).toBe(offPrimary);
    const patch = calls.find((c) => c.method === "PATCH")?.body as Record<string, unknown>;
    expect(patch.embedding_count).toBe(off.embeddingCount);
  });

  it("registers the companion profile before writing its vectors, and completes the run last", async () => {
    await compileRetrievalArtifacts(input({ userTurnProfile: COMPANION }));
    const order = calls.map((c, i) => ({ c, i }));
    const registerAt = order.find(({ c }) => c.method === "POST" && c.url.includes("foundation_retrieval_profiles")
      && (c.body as Array<Record<string, unknown>>)[0]?.id === HOSTED_USER_TURN_PROFILE_ID)?.i;
    const companionWriteAt = calls.indexOf(embeddingPosts(HOSTED_USER_TURN_PROFILE_ID)[0]);
    const completeAt = calls.findIndex((c) => c.method === "PATCH");
    expect(registerAt).toBeDefined();
    expect(registerAt!).toBeLessThan(companionWriteAt);
    expect(companionWriteAt).toBeLessThan(completeAt);
    expect((calls[completeAt].body as Record<string, unknown>).status).toBe("completed");
  });

  it("writes no companion rows for a corpus without conversations, and says why", async () => {
    const { embedder, batches } = recordingEmbedder();
    const result = await compileRetrievalArtifacts(input({ embedder, artifact: proseArtifact(), userTurnProfile: COMPANION }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.userTurnEmbeddingCount).toBe(0);
    expect(result.degradations.join(" ")).toContain("no conversational section units");
    expect(embeddingPosts(HOSTED_USER_TURN_PROFILE_ID)).toHaveLength(0);
    expect(calls.some((c) => c.method === "POST" && c.url.includes("foundation_retrieval_profiles")
      && JSON.stringify(c.body).includes(HOSTED_USER_TURN_PROFILE_ID))).toBe(false);
    // No second embedding call was made for the companion.
    expect(batches.flatMap((b) => b.texts).every((t) => !t.startsWith("I adopted"))).toBe(true);
  });

  it("skips the companion (nothing written) when no embedder is configured", async () => {
    const result = await compileRetrievalArtifacts(input({ embedder: null, userTurnProfile: COMPANION }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.userTurnEmbeddingCount).toBe(0);
    expect(result.degradations.join(" ")).toContain("user-turn companion skipped: no embedder configured");
    expect(calls.some((c) => c.url.includes("foundation_retrieval_embeddings"))).toBe(false);
  });

  it("refuses to write a companion that is in a different embedding space", async () => {
    const { profileDigest: _d, ...rest } = COMPANION;
    const shifted = { ...rest, embedding: { ...COMPANION.embedding, revision: "cf-2099-01-01" } };
    const wrong = { ...shifted, profileDigest: computeRetrievalProfileDigest(shifted) };
    const result = await compileRetrievalArtifacts(input({ userTurnProfile: wrong }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.degradations.join(" ")).toContain("different embedding space");
    expect(embeddingPosts(HOSTED_USER_TURN_PROFILE_ID)).toHaveLength(0);
  });

  it("a companion provider failure does not fail the run and writes nothing", async () => {
    // Companion batches carry no role prefix; primary batches do.
    const { embedder } = recordingEmbedder({ failWhen: (texts) => texts.every((t) => !t.includes("user:")) });
    const result = await compileRetrievalArtifacts(input({ embedder, userTurnProfile: COMPANION }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.embeddingCount).toBeGreaterThan(0);
    expect(result.userTurnEmbeddingCount).toBe(0);
    expect(result.degradations.join(" ")).toContain("user-turn companion skipped: provider exploded");
    expect(embeddingPosts(HOSTED_USER_TURN_PROFILE_ID)).toHaveLength(0);
    expect(embeddingDeletes()).toHaveLength(0);
    expect((calls.find((c) => c.method === "PATCH")?.body as Record<string, unknown>).status).toBe("completed");
  });

  it("a companion profile-registration failure does not fail the run", async () => {
    handler = (call) => (call.method === "POST" && call.url.includes("foundation_retrieval_profiles")
      && JSON.stringify(call.body).includes(HOSTED_USER_TURN_PROFILE_ID) ? respond({ message: "no" }, false) : null);
    const result = await compileRetrievalArtifacts(input({ userTurnProfile: COMPANION }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.degradations.join(" ")).toContain("profile registration failed");
    expect(embeddingPosts(HOSTED_USER_TURN_PROFILE_ID)).toHaveLength(0);
  });

  describe("all-or-nothing write", () => {
    const failCompanionWrite = (call: Call) =>
      call.method === "POST" && call.url.includes("foundation_retrieval_embeddings")
        && (call.body as Array<Record<string, unknown>>).some((r) => r.retrieval_profile_id === HOSTED_USER_TURN_PROFILE_ID)
        ? respond({ message: "write rejected" }, false) : null;

    it("rolls a failed companion write back and keeps the finished primary index", async () => {
      handler = failCompanionWrite;
      const result = await compileRetrievalArtifacts(input({ userTurnProfile: COMPANION }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.userTurnEmbeddingCount).toBe(0);
      expect(result.degradations.join(" ")).toContain("write failed and was rolled back");

      const deletes = embeddingDeletes();
      expect(deletes).toHaveLength(1);
      const query = decodeURIComponent(deletes[0].url);
      // The rollback is scoped by workspace AND companion profile AND an explicit unit list: it cannot
      // delete the primary profile's vectors or anyone else's rows.
      expect(query).toContain(`workspace_key=eq.${WORKSPACE}`);
      expect(query).toContain(`retrieval_profile_id=eq.${HOSTED_USER_TURN_PROFILE_ID}`);
      expect(query).not.toMatch(new RegExp(`retrieval_profile_id=eq\\.${PRIMARY.id}(&|$)`));
      expect(query).toMatch(/unit_id=in\.\(retrieval-unit-[a-f0-9]{32}\)/);
      expect((calls.find((c) => c.method === "PATCH")?.body as Record<string, unknown>).status).toBe("completed");
    });

    it("fails the run when the half-written companion cannot be rolled back", async () => {
      handler = (call) => failCompanionWrite(call)
        ?? (call.method === "DELETE" && call.url.includes("foundation_retrieval_embeddings") ? respond({ message: "no" }, false) : null);
      const result = await compileRetrievalArtifacts(input({ userTurnProfile: COMPANION }));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("RETRIEVAL_COMPILE_EMBEDDING_WRITE_FAILED");
      expect(result.reason).toBe("user_turn_companion_write_not_rolled_back");
      const patch = calls.find((c) => c.method === "PATCH")?.body as Record<string, unknown>;
      expect(patch.status).toBe("failed");
    });
  });
});
