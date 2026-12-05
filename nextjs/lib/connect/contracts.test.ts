import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateQualifiedDocumentInput } from "../../../shared/qualifiedDocumentInputs";
import {
  CONNECT_TOOLS,
  CONSENT_KINDS,
  DEFAULT_AUTO_APPROVE_PLANS,
  DEFAULT_ROUTE_POLICY,
  DEFAULT_SHARE_WITH_AGENT,
  INGEST_PLAN_STATES,
  QUOTE_NAME_PATTERN,
  ROUTE_KINDS,
  SHARE_WITH_AGENT_LEVELS,
  SOURCE_GRANT_ACTIONS,
  type ConsentRecord,
  type IngestPlan,
  type Route,
  type RouteSummary,
  type SourceGrant,
} from "./contracts";

const cloud = (kind: "cloud_native" | "cloud_ocr") => ({
  kind,
  items: 0,
  bytes: 0,
  pages: { measured: 0, declared: 0, unknown: 0 },
  credits: { reserved: 0, max: 0 },
  usd: { estimate: 0, max: 0 },
  consent: { kind, required: true },
}) as const;

describe("contract shapes", () => {
  it("the defaults are the safe ones: cloud allowed per file with consent, aggregates only, no auto-approval", () => {
    expect(DEFAULT_ROUTE_POLICY).toBe("cloud_allowed");
    expect(DEFAULT_SHARE_WITH_AGENT).toBe("aggregates");
    expect(DEFAULT_AUTO_APPROVE_PLANS).toBe(false);
    expect(SHARE_WITH_AGENT_LEVELS).toEqual(["aggregates", "names", "redacted_content"]);
  });

  it("the vocabularies are the design's", () => {
    expect(SOURCE_GRANT_ACTIONS).toEqual(["list_metadata", "read_content_local", "upload_for_processing", "watch"]);
    expect(ROUTE_KINDS).toEqual(["cloud_native", "cloud_ocr", "local_native", "skipped"]);
    expect(INGEST_PLAN_STATES).toEqual(["draft", "proposed", "approved", "transferring", "paused", "complete", "withdrawn", "expired"]);
    expect(CONSENT_KINDS).toEqual([
      "bridge_login", "cloud_native", "cloud_ocr", "local_only_items", "share_with_agent", "contribution_private", "contribution_catalog",
    ]);
  });

  it("a grant, a plan, a route summary and a consent record can be written with these types", () => {
    // Type-level: this fails `tsc` if a field is renamed or dropped. A local-only grant carries no upload action.
    const grant: SourceGrant = {
      grantId: "g", workspaceKey: "w", userId: "u", deviceLabel: "Desk Laptop", principalKind: "local_bridge",
      actions: ["list_metadata", "read_content_local"], where: ["root-a"], excludeProfiles: [], maxFiles: 0, maxTotalBytes: 0,
      maxCredits: 0, maxCreditsPerPlan: 0, validUntil: "2026-12-31T00:00:00Z", routePolicy: "local_only", shareWithAgent: "aggregates",
      autoApprovePlans: false, authorizationRevision: 1, createdAt: "2026-11-30T00:00:00Z", revokedAt: null,
    };
    const summary: RouteSummary = {
      cloud_native: cloud("cloud_native"),
      cloud_ocr: cloud("cloud_ocr"),
      local_native: { kind: "local_native", items: 0, bytes: 0, credits: 0, usd: 0, consent: { kind: "local_only_items", required: false } },
      skipped: { kind: "skipped", items: 0, byReason: { encrypted: 1 }, consent: null },
      needs_decision: 0,
    };
    const plan: IngestPlan = {
      planId: "p", grantId: grant.grantId, state: "draft", pausedBecause: null, manifestDigest: "sha256:abc", policyFingerprint: "f",
      pricingFingerprint: "f", counts: { items: 0, bytes: 0 }, routeSummary: summary, createdAt: "2026-11-30T00:00:00Z",
    };
    const consent: ConsentRecord = {
      kind: "share_with_agent", textVersion: "connect-consent-v1", grantId: grant.grantId, planId: null, itemCount: null,
      shareLevel: "names", trainingAndBenchmarkUse: null, recordedAt: "2026-11-30T00:00:00Z", recordedBy: "signed_in_person",
    };
    const routes: Route[] = [summary.cloud_native, summary.cloud_ocr, summary.local_native, summary.skipped];
    expect(routes.map((route) => route.kind)).toEqual([...ROUTE_KINDS]);
    expect(grant.actions).not.toContain("upload_for_processing");
    expect(plan.routeSummary.needs_decision).toBe(0);
    expect(consent.recordedBy).toBe("signed_in_person");
  });
});

describe("plan item names", () => {
  it("the quote name keeps only the extension, and the quote route's own validator accepts it", () => {
    expect("file-001.pdf").toMatch(QUOTE_NAME_PATTERN);
    expect("file-1204.docx").toMatch(QUOTE_NAME_PATTERN);
    for (const real of ["contract-acme.pdf", "file-1.pdf", "file-001.pdf.exe", "../file-001.pdf"]) expect(real).not.toMatch(QUOTE_NAME_PATTERN);
    const decision = validateQualifiedDocumentInput({ originalFilename: "file-001.pdf", declaredMimeType: "application/pdf" });
    expect(decision.valid).toBe(true);
  });
});

describe("tool table", () => {
  it("has the design's surface A and surface B tools, once each", () => {
    const names = CONNECT_TOOLS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    expect(CONNECT_TOOLS.filter((tool) => tool.surface === "A")).toHaveLength(14);
    expect(CONNECT_TOOLS.filter((tool) => tool.surface === "B")).toHaveLength(25);
  });

  it("every tool has a title, a closed input list with no path, url, bytes or tenant, and unique failure codes", () => {
    for (const tool of CONNECT_TOOLS) {
      expect(tool.title.length, tool.name).toBeGreaterThan(3);
      expect(new Set(tool.failureCodes).size, tool.name).toBe(tool.failureCodes.length);
      for (const key of tool.input) {
        expect(key, `${tool.name}.${key}`).not.toMatch(/path|url|uri|bytes|base64|sql|workspace|tenant|userid|accesstoken|bearer|apikey|secret|password|filename|content\b/i);
      }
    }
  });

  it("confirmation follows annotation: read-only is C0, a destructive local tool asks the host, a spend or a change is a signed-in confirmation", () => {
    for (const tool of CONNECT_TOOLS) {
      if (tool.annotation === "RO") expect(tool.confirmation, tool.name).toBe("C0");
      if (tool.annotation === "DS") expect(tool.confirmation, tool.name).toBe("C1");
    }
    const c2 = CONNECT_TOOLS.filter((tool) => tool.confirmation === "C2").map((tool) => tool.name).sort();
    expect(c2).toEqual(["propose_world_mount", "propose_world_purchase", "start_sync", "submit_contribution", "submit_plan"]);
    for (const tool of CONNECT_TOOLS.filter((candidate) => candidate.confirmation === "C2")) {
      expect(tool.auditRow, tool.name).toBe(true);
    }
  });

  it("surface A tools carry an agent scope and a rate; the remote tools never send file content", () => {
    for (const tool of CONNECT_TOOLS.filter((candidate) => candidate.surface === "A")) {
      expect(tool.scope, tool.name).toMatch(/^agent:(read|steward|propose)$/);
      expect(tool.ratePerMinute, tool.name).toBeGreaterThan(0);
      if (tool.annotation !== "RO") expect(tool.scope, tool.name).toBe("agent:propose");
    }
  });

  it("only upload and watch scopes can send anything: a tool that opens the network and writes needs one of them", () => {
    for (const tool of CONNECT_TOOLS.filter((candidate) => candidate.surface === "B" && candidate.openWorld && candidate.annotation !== "RO" && candidate.annotation !== "DS")) {
      expect(["upload_for_processing", "watch"], tool.name).toContain(tool.scope);
    }
  });
});

describe("source", () => {
  it("contracts and error codes import nothing, so every later work order can import them", () => {
    for (const file of ["./contracts.ts", "./error-codes.ts", "./consent.ts", "./consent-facts.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(source, file).not.toMatch(/^\s*import\s|require\(|from\s+["']/m);
    }
  });
});
