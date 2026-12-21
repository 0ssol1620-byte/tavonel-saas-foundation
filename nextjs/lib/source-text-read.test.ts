import { beforeEach, describe, expect, it, vi } from "vitest";

/*
  W35-55: the production source readers, with the bucket and the compile's own checks replaced by doubles. What is proven here is THIS module's
  logic: which source is ready, what is held and why, what is deferred, what the compile's gate stops, and that no text escapes a failure.
  The compile's checks (ocrSchemaUnbound, ocrCandidate, validateCollectionOcrInput) have their own suites and are shared by import.
*/

const { MAX_DERIVED, state } = vi.hoisted(() => ({ MAX_DERIVED: 1000, state: {
  signer: { ok: true } as unknown,
  gate: { ok: true } as { ok: boolean; code?: string },
  listed: { ok: true, objects: [] as unknown[] } as { ok: boolean; code?: string; objects?: unknown[] },
  documents: [] as Array<Record<string, unknown>>,
  ambiguous: [] as string[],
  bodies: new Map<string, unknown>(),
  gateCalls: [] as unknown[][],
  fetched: [] as string[],
  boundsSeen: [] as number[],
  unusable: new Set<string>(),
} }));

vi.mock("./r2-synthetic-canary", () => ({ readR2SignerEnv: () => state.signer }));
vi.mock("./immutable-keys", () => ({
  groupImmutableDocuments: () => [],
  selectCurrentDocumentVersions: () => ({ documents: state.documents, ambiguousDocumentIds: state.ambiguous }),
}));
vi.mock("./r2-objects", () => ({
  MAX_DERIVED_JSON_BYTES: MAX_DERIVED,
  listImmutableWorkspaceObjects: async () => state.listed,
  getWorkspaceOcrJson: async (_signer: unknown, _ws: string, key: string, _now: Date, bound: number) => {
    state.fetched.push(key);
    state.boundsSeen.push(bound);
    const body = state.bodies.get(key);
    if (body === undefined) return { ok: false, code: "NOT_FOUND" };
    if (body && typeof body === "object" && "__size" in (body as object)) return { ok: false, sizeLimit: { bound: (body as { bound: number }).bound } };
    if (body && typeof body === "object" && "__code" in (body as object)) return { ok: false, code: (body as { __code: string }).__code };
    return { ok: true, json: body, byteLength: JSON.stringify(body).length };
  },
}));
vi.mock("./collection-compile-run", () => ({
  COMPILE_INPUT_MAX_OCR_BYTES: 500,
  readCompileAuthorization: async (...args: unknown[]) => { state.gateCalls.push(args); return state.gate; },
  ocrSchemaUnbound: (body: Record<string, unknown>) => body.__unbound === true,
  ocrCandidate: (document: Record<string, unknown>, body: Record<string, unknown>) => ({ document, body }),
}));
vi.mock("./collection-compiler", () => ({
  validateCollectionOcrInput: (candidate: { body: Record<string, unknown> }) => (state.unusable.has(String(candidate.body.id)) ? null : { text: String(candidate.body.text) }),
}));
vi.mock("../../shared/compiledWorldValidation", () => ({ documentsWithoutRegions: (list: Array<{ body: Record<string, unknown> }>) => list.filter((c) => c.body.noRegions === true) }));

import { createR2SourceReadiness, createR2SourceTextPort } from "./source-text-read";

const WS = "pilot-alpha";
const id = (n: number) => `${n.toString(16).padStart(8, "0")}-aaaa-4aaa-8aaa-${n.toString(16).padStart(12, "0")}`;
const doc = (n: number, over: Record<string, unknown> = {}) => ({ documentId: id(n), versionKey: `vk${n}`, hasOcrJson: true, sanitizedKey: `s${n}`, ocrJsonKey: `o${n}`, ...over });
const body = (n: number, text = `text ${n}`, over: Record<string, unknown> = {}) => ({ id: `b${n}`, text, ...over });

beforeEach(() => {
  Object.assign(state, { signer: { ok: true }, gate: { ok: true }, listed: { ok: true, objects: [] }, documents: [], ambiguous: [], bodies: new Map(), gateCalls: [], fetched: [], boundsSeen: [], unusable: new Set() });
});

describe("source readiness", () => {
  it("is ready when the current version has an OCR result, and says why not otherwise", async () => {
    state.documents = [doc(1), doc(2, { hasOcrJson: false }), doc(3, { sanitizedKey: null }), doc(4, { ocrJsonKey: "" })];
    state.ambiguous = [id(5)];
    const out = await createR2SourceReadiness().check(WS, [id(1), id(2), id(3), id(4), id(5), id(6)]);
    if (!out.ok) throw new Error(out.code);
    expect(out.verdicts.get(id(1))).toEqual({ ready: true, versionKey: "vk1" });
    for (const n of [2, 3, 4, 6]) expect(out.verdicts.get(id(n)), String(n)).toEqual({ ready: false, reason: "OCR_NOT_READY" });
    expect(out.verdicts.get(id(5))).toEqual({ ready: false, reason: "SOURCE_VERSION_AMBIGUOUS" });
    expect(state.fetched).toEqual([]); // names only: no object is read
  });

  it("answers not-known, never not-ready, when the bucket or its signer cannot be reached", async () => {
    state.signer = null;
    expect(await createR2SourceReadiness().check(WS, [id(1)])).toEqual({ ok: false, code: "SIGNER_NOT_CONFIGURED" });
    state.signer = { ok: true };
    state.listed = { ok: false, code: "LIST_FAILED" };
    expect(await createR2SourceReadiness().check(WS, [id(1)])).toEqual({ ok: false, code: "LIST_FAILED" });
  });
});

describe("source text", () => {
  const read = (ids: number[], over: { expected?: Record<number, string>; maxOcrBytes?: number } = {}) => createR2SourceTextPort().read({
    workspaceKey: WS, documentIds: ids.map(id), maxOcrBytes: over.maxOcrBytes ?? 10_000,
    expectedVersions: new Map(ids.map((n) => [id(n), over.expected?.[n] ?? `vk${n}`])),
  });

  it("passes the compile's customer-data gate for exactly these sources before it lists or reads anything", async () => {
    state.documents = [doc(1)];
    state.bodies.set("o1", body(1));
    await read([1]);
    expect(state.gateCalls).toEqual([[WS, [id(1)]]]);
    state.gate = { ok: false, code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE" };
    state.fetched = [];
    expect(await read([1])).toEqual({ ok: false, code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE", retryable: false });
    state.gate = { ok: false, code: "CONNECTOR_SOURCE_ACCESS_UNAVAILABLE" };
    expect(await read([1])).toEqual({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_UNAVAILABLE", retryable: true });
    expect(state.fetched).toEqual([]);
  });

  it("returns the text of a source whose version is the one that was scanned", async () => {
    state.documents = [doc(1), doc(2)];
    state.bodies.set("o1", body(1, "alpha")).set("o2", body(2, "beta"));
    const out = await read([1, 2]);
    if (!out.ok) throw new Error(out.code);
    expect([...out.texts.entries()]).toEqual([[id(1), { versionKey: "vk1", text: "alpha" }], [id(2), { versionKey: "vk2", text: "beta" }]]);
    expect(out.held.size + out.deferred.size).toBe(0);
  });

  it("holds a source that changed, vanished or became ambiguous as source_changed, and does not read its OCR result", async () => {
    state.documents = [doc(1), doc(2)];
    state.ambiguous = [id(3)];
    state.bodies.set("o1", body(1)).set("o2", body(2));
    const out = await read([1, 2, 3, 4], { expected: { 2: "vk-old" } });
    if (!out.ok) throw new Error(out.code);
    expect([...out.texts.keys()]).toEqual([id(1)]);
    expect(Object.fromEntries(out.held)).toEqual({ [id(2)]: "source_changed", [id(3)]: "source_changed", [id(4)]: "source_changed" });
    expect(state.fetched).toEqual(["o1"]);
  });

  it("holds as source_unavailable a source without its OCR result or whose object cannot be fetched, as ocr_unusable one the compile would refuse", async () => {
    state.documents = [doc(1, { hasOcrJson: false }), doc(2), doc(3), doc(4), doc(5), doc(6), doc(7)];
    state.bodies.set("o3", body(3, "x", { __unbound: true })).set("o4", body(4, "x", { noRegions: true })).set("o5", body(5)).set("o6", { __code: "PARSE_FAILED" }).set("o7", "a string");
    state.unusable.add("b5");
    const out = await read([1, 2, 3, 4, 5, 6, 7]);
    if (!out.ok) throw new Error(out.code);
    expect(out.texts.size).toBe(0);
    expect(Object.fromEntries(out.held)).toEqual({
      [id(1)]: "source_unavailable", [id(2)]: "source_unavailable", [id(3)]: "ocr_unusable", [id(4)]: "ocr_unusable", [id(5)]: "ocr_unusable", [id(6)]: "ocr_unusable", [id(7)]: "ocr_unusable",
    });
  });

  it("holds a source over the per-object bound as source_too_large, and defers one that only does not fit what is left of this call", async () => {
    state.documents = [doc(1), doc(2), doc(3)];
    state.bodies.set("o1", body(1, "a".repeat(300))).set("o2", { __size: true, bound: 200 }).set("o3", { __size: true, bound: MAX_DERIVED });
    const out = await read([1, 2, 3], { maxOcrBytes: 400 });
    if (!out.ok) throw new Error(out.code);
    expect([...out.texts.keys()]).toEqual([id(1)]);
    expect([...out.deferred]).toEqual([id(2)]);
    expect(Object.fromEntries(out.held)).toEqual({ [id(3)]: "source_too_large" });
    // the call's budget is the smaller of the caller's and the compile's, and each fetch is bounded by what is left
    expect(state.boundsSeen[0]).toBe(400);
    expect(state.boundsSeen[1]).toBeLessThan(400);
  });

  it("a source too big for an empty budget is held, not deferred forever", async () => {
    state.documents = [doc(1)];
    state.bodies.set("o1", { __size: true, bound: 200 });
    const out = await read([1], { maxOcrBytes: 200 });
    if (!out.ok) throw new Error(out.code);
    expect(Object.fromEntries(out.held)).toEqual({ [id(1)]: "source_too_large" });
    expect(out.deferred.size).toBe(0);
  });

  it("caps the call at the compile's own OCR byte limit whatever the caller asks", async () => {
    state.documents = [doc(1)];
    state.bodies.set("o1", body(1));
    await read([1], { maxOcrBytes: Number.MAX_SAFE_INTEGER });
    expect(state.boundsSeen[0]).toBeLessThanOrEqual(500);
  });

  it("stops the whole call, without partial text, on a bucket that is not the foundation's; a missing signer or listing is retryable", async () => {
    state.documents = [doc(1), doc(2)];
    state.bodies.set("o1", body(1)).set("o2", { __code: "BUCKET_NOT_FOUNDATION" });
    expect(await read([1, 2])).toEqual({ ok: false, code: "BUCKET_NOT_FOUNDATION", retryable: false });
    state.signer = null;
    expect(await read([1])).toEqual({ ok: false, code: "SIGNER_NOT_CONFIGURED", retryable: true });
    state.signer = { ok: true };
    state.listed = { ok: false, code: "LIST_FAILED" };
    expect(await read([1])).toEqual({ ok: false, code: "LIST_FAILED", retryable: true });
  });

  it("never lets an exception's message out", async () => {
    state.documents = [doc(1)];
    state.bodies = new Map([["o1", body(1)]]);
    state.listed = { get ok(): boolean { throw new Error("secret R2 endpoint https://x.r2.example"); } } as never;
    const out = await read([1]);
    expect(out).toEqual({ ok: false, code: "SOURCE_TEXT_UNAVAILABLE", retryable: true });
    expect(JSON.stringify(out)).not.toMatch(/secret|r2\.example/);
  });
});
