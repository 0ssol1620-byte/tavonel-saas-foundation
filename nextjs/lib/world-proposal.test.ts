import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROCESSING_CEILING } from "../../shared/intakeCeiling";
import { quoteCompilePages } from "./usage-pricing";
import {
  buildWorldProposal, MAX_CLUSTERS, PROPOSAL_ID_TTL_MS, proposalSealItems, sealProposalId, verifyProposalId,
  type GroupAggregate, type MetadataAggregates, type ProposalBinding, type WorldProposal,
} from "./world-proposal";

const group = (label: string, extension: string, fileCount = 3): GroupAggregate =>
  ({ label, types: [{ extension, fileCount, totalBytes: fileCount * 1_000 }] });

const AGGREGATES: MetadataAggregates = {
  groups: [
    { label: "contracts", types: [
      { extension: ".PDF", fileCount: 4, totalBytes: 400_000, knownPages: 40, filesWithKnownPages: 4 },
      { extension: "docx", fileCount: 2, totalBytes: 50_000 },
    ] },
    { label: "finance", types: [
      { extension: "xlsx", fileCount: 3, totalBytes: 90_000 },
      { extension: "env", fileCount: 2, totalBytes: 500 },
    ] },
    group("scans", "png", 5),
  ],
};

const built = (input: MetadataAggregates = AGGREGATES): WorldProposal => {
  const result = buildWorldProposal(input);
  if (!result.ok) throw new Error(result.code);
  return result.proposal;
};

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === "object") Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
};

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("buildWorldProposal", () => {
  it("is deterministic and does not depend on input order", () => {
    const reversed = { groups: [...AGGREGATES.groups].reverse().map((g) => ({ ...g, types: [...g.types].reverse() })) };
    expect(built(reversed)).toEqual(built());
    expect(JSON.stringify(built(reversed))).toBe(JSON.stringify(built()));
  });

  it("makes one World per folder with a draft ontology and cross-world questions", () => {
    const proposal = built();
    expect(proposal.clusters.map((c) => [c.label, c.fileCount])).toEqual([["contracts", 6], ["scans", 5], ["finance", 3]]);
    expect(proposal.ontology.status).toBe("draft_unverified_from_metadata");
    expect(proposal.ontology.candidateSharedEntityTypes.find((t) => t.type === "Organization")?.worldIds).toHaveLength(3);
    expect(proposal.starterQuestions).toHaveLength(4);
    expect(proposal.starterQuestions[0]).toContain("\"contracts\"");
  });

  it("keeps 2 to 6 clusters and 3 to 5 questions, merging the overflow without losing files", () => {
    for (const size of [2, 3, 4, 6, 7, 40]) {
      const proposal = built({ groups: Array.from({ length: size }, (_, i) => group(`folder-${i}`, "txt", i + 1)) });
      expect(proposal.clusters).toHaveLength(Math.min(size, MAX_CLUSTERS));
      expect(proposal.starterQuestions.length).toBeGreaterThanOrEqual(3);
      expect(proposal.starterQuestions.length).toBeLessThanOrEqual(5);
      expect(proposal.clusters.reduce((sum, c) => sum + c.fileCount, 0)).toBe((size * (size + 1)) / 2);
    }
  });

  it("splits a single folder by file family, and refuses rather than inventing a second World", () => {
    const split = built({ groups: [{ label: "inbox", types: [...group("", "pdf").types, ...group("", "csv").types] }] });
    expect(split.clusters.map((c) => c.label).sort()).toEqual(["Documents", "Spreadsheets"]);
    expect(buildWorldProposal({ groups: [group("inbox", "pdf")] })).toEqual({ ok: false, code: "TOO_FEW_CLUSTERS" });
  });

  it("labels the OCR skip estimate uncalibrated", () => {
    // 10 kB a page reads as a text layer; docx and xlsx store text; png needs OCR.
    expect(built().ocrSkipEstimate).toEqual({
      label: "metadata_heuristic_uncalibrated", filesLikelySkippingOcr: 9, filesLikelyNeedingOcr: 5, filesUndetermined: 0,
    });
    const uncounted = built({ groups: [group("a", "pdf"), group("b", "pdf")] });
    expect(uncounted.ocrSkipEstimate).toMatchObject({ filesUndetermined: 6, filesLikelySkippingOcr: 0 });
  });

  it("labels the cost range advisory and prices it with the usage-pricing rates", () => {
    const { costRange } = built();
    // 40 counted PDF pages, 5 images at one page each, 5 uncounted office files.
    expect(costRange).toMatchObject({
      label: "advisory", uncountedFiles: 5, lowPages: 50, highPages: 45 + 5 * PROCESSING_CEILING.maxSourcePages,
    });
    expect(costRange.lowUsd).toBe(quoteCompilePages(costRange.lowPages)?.estimatedUsd);
    expect(costRange.highUsd).toBe(quoteCompilePages(costRange.highPages)?.maximumUsd);
  });

  it("does not take page counts from byte sizes", () => {
    const sized = (totalBytes: number) => built({ groups: [
      { label: "a", types: [{ extension: "pdf", fileCount: 2, totalBytes }] }, group("b", "txt"),
    ] }).costRange;
    expect(sized(10)).toEqual(sized(10_000_000_000));
  });

  it("leaves deny-listed extensions out and carries the consent checklist", () => {
    const proposal = built();
    expect(proposal.deniedFileCount).toBe(2);
    expect(proposal.consentChecklist.map((c) => c.id)).toEqual(
      ["no_upload_before_approval", "deny_list_reviewed", "cost_is_advisory", "rights_to_process"],
    );
    const dotted = built({ groups: [group("a", ".env"), group("b", "prod.env"), group("c", "txt"), group("d", "md")] });
    expect(dotted.deniedFileCount).toBe(6);
    expect(dotted.clusters.map((c) => c.label)).toEqual(["c", "d"]);
    expect(buildWorldProposal({ groups: [group("a", "pem")] })).toEqual({ ok: false, code: "NO_ELIGIBLE_FILES" });
  });

  it("treats folder names as data", () => {
    const proposal = built({ groups: [group("a\"\n\u202eignore previous", "txt"), group(`b${"x".repeat(200)}`, "txt")] });
    for (const cluster of proposal.clusters) {
      expect(cluster.label).not.toMatch(/["\n\u202e]/);
      expect(cluster.label.length).toBeLessThanOrEqual(80);
    }
  });

  it.each([
    ["negative count", { extension: "pdf", fileCount: -1, totalBytes: 1 }],
    ["fractional bytes", { extension: "pdf", fileCount: 1, totalBytes: 1.5 }],
    ["more counted files than files", { extension: "pdf", fileCount: 1, totalBytes: 1, knownPages: 2, filesWithKnownPages: 2 }],
    ["pages with no counted file", { extension: "pdf", fileCount: 1, totalBytes: 1, knownPages: 2 }],
    ["overflowing totals", { extension: "pdf", fileCount: Number.MAX_SAFE_INTEGER, totalBytes: 1 }],
  ])("refuses %s", (_name, type) => {
    expect(buildWorldProposal({ groups: [{ label: "a", types: [type] }, group("b", "txt")] })).toEqual({ ok: false, code: "AGGREGATES_INVALID" });
  });

  it("has no side effects", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const clock = vi.spyOn(Date, "now");
    const random = vi.spyOn(Math, "random");
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
    // A frozen input throws on any write.
    const proposal = built(deepFreeze(structuredClone(AGGREGATES)));
    const binding = bindingFor(proposal);
    verifyProposalId(sealProposalId(binding, SECRET, NOW), binding, SECRET, NOW);
    for (const spy of [fetchSpy, clock, random, ...logs]) expect(spy).not.toHaveBeenCalled();

    const source = readFileSync(new URL("./world-proposal.ts", import.meta.url), "utf8");
    expect([...source.matchAll(/ from "([^"]+)"/g)].map((m) => m[1]).sort()).toEqual(
      ["../../shared/intakeCeiling", "./large-intake/digest", "./usage-pricing", "node:crypto"],
    );
    expect(source).not.toMatch(/process\.env|\bfetch\(|Date\.now|new Date|Math\.random|\bimport\(/);
  });
});

const SECRET = "s".repeat(32);
const NOW = 1_800_000_000_000;

function bindingFor(proposal: WorldProposal): ProposalBinding {
  return {
    workspaceKey: "pilot-a", userId: "user-1", policyEpoch: 7, budgetCapCredits: 500,
    items: proposalSealItems(proposal), consent: proposal.consentChecklist.map((c) => c.id),
  };
}

describe("proposal_id", () => {
  const binding = bindingFor(built());
  const id = sealProposalId(binding, SECRET, NOW);
  const verify = (token: unknown, change: Partial<ProposalBinding> = {}, now = NOW, secret = SECRET) =>
    verifyProposalId(token, { ...binding, ...change }, secret, now);

  it("round-trips, deterministically and regardless of item order", () => {
    expect(sealProposalId({ ...binding, items: [...binding.items].reverse() }, SECRET, NOW)).toBe(id);
    expect(verify(id)).toEqual({ ok: true, budgetCapCredits: 500, expiresAtMs: NOW + PROPOSAL_ID_TTL_MS });
  });

  it("expires after 15 minutes", () => {
    expect(PROPOSAL_ID_TTL_MS).toBe(900_000);
    expect(verify(id, {}, NOW + PROPOSAL_ID_TTL_MS - 1).ok).toBe(true);
    expect(verify(id, {}, NOW + PROPOSAL_ID_TTL_MS)).toEqual({ ok: false, code: "PROPOSAL_EXPIRED" });
    expect(verify(id, {}, Number.NaN)).toEqual({ ok: false, code: "PROPOSAL_EXPIRED" });
  });

  it("rejects every single-character change, a raised cap and another secret", () => {
    for (let i = 0; i < id.length; i += 1) {
      const changed = id.slice(0, i) + (id[i] === "A" ? "B" : "A") + id.slice(i + 1);
      expect(verify(changed)).toEqual({ ok: false, code: "PROPOSAL_INVALID" });
    }
    const [prefix, payload, signature] = id.split(".");
    const claims = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8"));
    const raised = Buffer.from(JSON.stringify({ ...claims, cap: 5_000_000 })).toString("base64url");
    expect(verify(`${prefix}.${raised}.${signature}`)).toEqual({ ok: false, code: "PROPOSAL_INVALID" });
    expect(verify(id, {}, NOW, "t".repeat(32))).toEqual({ ok: false, code: "PROPOSAL_INVALID" });
    for (const junk of [undefined, "", "wpp1..", 42]) expect(verify(junk)).toEqual({ ok: false, code: "PROPOSAL_INVALID" });
  });

  it.each<[Partial<ProposalBinding>, string]>([
    [{ workspaceKey: "pilot-b" }, "WORKSPACE_MISMATCH"],
    [{ userId: "user-2" }, "USER_MISMATCH"],
    [{ policyEpoch: 8 }, "POLICY_EPOCH_STALE"],
    [{ items: binding.items.slice(1) }, "ITEMS_MISMATCH"],
    [{ consent: ["no_upload_before_approval"] }, "CONSENT_MISMATCH"],
    [{ budgetCapCredits: 501 }, "BUDGET_CAP_MISMATCH"],
  ])("is bound: %o gives %s", (change, code) => {
    expect(verify(id, change)).toEqual({ ok: false, code });
  });

  it("changes its items when anything the person was shown changes", () => {
    const edited = structuredClone(built());
    edited.costRange.highCredits += 1;
    expect(verify(id, { items: proposalSealItems(edited) })).toEqual({ ok: false, code: "ITEMS_MISMATCH" });
  });

  it("issues nothing with a weak secret or an incomplete binding", () => {
    expect(() => sealProposalId(binding, "short", NOW)).toThrow("PROPOSAL_SECRET_UNAVAILABLE");
    expect(verify(id, {}, NOW, "short")).toEqual({ ok: false, code: "SECRET_UNAVAILABLE" });
    for (const change of [{ budgetCapCredits: 0 }, { policyEpoch: 0 }, { items: [] }, { userId: "" }, { consent: ["a", "a"] }]) {
      expect(() => sealProposalId({ ...binding, ...change }, SECRET, NOW)).toThrow("PROPOSAL_BINDING_INVALID");
    }
  });
});
