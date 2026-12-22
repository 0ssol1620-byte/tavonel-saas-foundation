/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads untyped JSON-RPC bodies */
import { createMemoryManifestPort, type ManifestPort } from "./workflow-mcp-manifest";
import { sealRootGrant } from "./workflow-mcp-root-grant";
import type { SourceMeta } from "./workflow-mcp-sources";
import type { ReadinessVerdict, SourceTextPort, SourceTextResult } from "./source-text-read";
import type { SourceAccessPort, WorkflowSourcesDeps } from "./workflow-mcp-sources-tools";
import { KEY, USER, WS, WORKSPACE_EPOCH, makeDeps, principal } from "./workflow-mcp-testkit";

/*
  W35-55 test doubles for scan_sources / classify_sources. Nothing here is imported by production code. Every double records its calls, so a test
  can say "nothing was read" or "the access check ran before the first read".
*/

export const SRC_MIME = "application/pdf";
/** A valid, distinct document UUID per number. */
export const docId = (n: number): string => `${n.toString(16).padStart(8, "0")}-aaaa-4aaa-8aaa-${n.toString(16).padStart(12, "0")}`;

export const CONTRACT_TEXT = "This Agreement is made between the parties hereinafter named. The contract is governed by the governing law of Korea. In witness whereof, the parties sign. 계약서 체결.";
export const INVOICE_TEXT = "Invoice number 1234. Bill to Acme. Subtotal 100. Amount due 100. Payment terms net 30. Remit to the bank. 청구서 공급가액.";
export const NOISE_TEXT = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor";

export type SourceFixture = { id: string; text?: string; ready?: boolean | "ambiguous"; origin?: "upload" | "connector"; bytes?: number; versionKey?: string };

export function makeSources(fixtures: readonly SourceFixture[], over: { denied?: Iterable<string> } = {}, now: () => number = () => Date.parse("2026-11-30T00:00:00.000Z")) {
  const state = {
    fixtures: new Map(fixtures.map((f) => [f.id, { ...f }])),
    denied: new Set<string>(over.denied ?? []),
    accessDown: false, listDown: false, readinessDown: false, textDown: false as false | { code: string; retryable: boolean },
    held: new Map<string, "source_changed" | "source_unavailable" | "source_too_large" | "ocr_unusable">(),
    calls: { list: [] as Array<{ after: string | null; limit: number }>, access: [] as string[][], readiness: [] as string[][], text: [] as string[][], order: [] as string[] },
  };
  const meta = (f: SourceFixture): SourceMeta => ({
    id: f.id, handle: `Source ${f.id.slice(0, 6).toUpperCase()}`, origin: f.origin ?? "upload", provider: f.origin === "connector" ? "google_drive" : null,
    mimeType: SRC_MIME, bytes: f.bytes ?? 1000, addedAt: "2026-11-29T10:00:00.000Z",
  });
  const sorted = () => [...state.fixtures.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  const access: SourceAccessPort = {
    async readable(_p, ids) {
      state.calls.access.push([...ids]);
      state.calls.order.push("access");
      if (state.accessDown) return { ok: false };
      return { ok: true, readable: new Set(ids.filter((id) => !state.denied.has(id))) };
    },
  };
  const texts: SourceTextPort = {
    async read({ documentIds, expectedVersions }): Promise<SourceTextResult> {
      state.calls.text.push([...documentIds]);
      state.calls.order.push("text");
      if (state.textDown) return { ok: false, ...state.textDown };
      const out = new Map<string, { versionKey: string; text: string }>();
      const held = new Map<string, any>();
      for (const id of documentIds) {
        const f = state.fixtures.get(id);
        const version = f?.versionKey ?? "v1";
        const expected = expectedVersions.get(id);
        if (!f) { held.set(id, "source_changed"); continue; }
        if (expected !== undefined && expected !== version) { held.set(id, "source_changed"); continue; }
        if (state.held.has(id)) { held.set(id, state.held.get(id)); continue; }
        out.set(id, { versionKey: version, text: f.text ?? "" });
      }
      return { ok: true, texts: out, held, deferred: new Set() };
    },
  };
  const manifests = createMemoryManifestPort(now);
  const deps: WorkflowSourcesDeps = {
    catalog: {
      async describe(_ws, ids) {
        return { ok: true, sources: ids.map((id) => state.fixtures.get(id)).filter((f): f is SourceFixture => f !== undefined).map(meta) };
      },
    },
    lister: {
      async list(_ws, after, limit) {
        state.calls.list.push({ after, limit });
        if (state.listDown) return { ok: false, code: "SOURCE_DETAILS_UNAVAILABLE" };
        const rest = sorted().filter((f) => after === null || f.id > after);
        return { ok: true, sources: rest.slice(0, limit).map(meta), more: rest.length > limit };
      },
    },
    readiness: {
      async check(_ws, ids) {
        state.calls.readiness.push([...ids]);
        if (state.readinessDown) return { ok: false, code: "SOURCE_READINESS_UNAVAILABLE" };
        const verdicts = new Map<string, ReadinessVerdict>();
        for (const id of ids) {
          const f = state.fixtures.get(id);
          const ready = f?.ready ?? true;
          verdicts.set(id, ready === true ? { ready: true, versionKey: f?.versionKey ?? "v1" } : { ready: false, reason: ready === "ambiguous" ? "SOURCE_VERSION_AMBIGUOUS" : "OCR_NOT_READY" });
        }
        return { ok: true, verdicts };
      },
    },
    access, manifests: manifests as ManifestPort, texts,
    policyEpoch: async () => WORKSPACE_EPOCH,
  };
  return { state, deps, manifests };
}

/** A root grant the way the trusted screen mints one (the test double of grantRoot). */
export function mintRootGrant(over: Partial<Parameters<typeof sealRootGrant>[0]> = {}, now = Date.parse("2026-11-30T00:00:00.000Z")): string {
  return sealRootGrant({ key: KEY, now, workspaceKey: WS, userId: USER, kind: "library", epoch: WORKSPACE_EPOCH, ...over }).id;
}

export function makeSourcesHarness(fixtures: readonly SourceFixture[], over: { denied?: Iterable<string>; jobOver?: Parameters<typeof makeDeps>[1] } = {}) {
  // One clock for the tools, the grants and the manifest store: the harness's, so advance() ages all three.
  let clock: () => number = () => 0;
  const src = makeSources(fixtures, { denied: over.denied }, () => clock());
  const harness = makeDeps({ sources: src.deps }, over.jobOver);
  clock = harness.now;
  // `deps` is the TOOLS' dependency object (with `sources` inside); the sources' own is `sourceDeps`.
  return { ...harness, state: src.state, manifests: src.manifests, sourceDeps: src.deps, grant: () => mintRootGrant({}, harness.now()), who: (extra = {}) => principal(extra) };
}
