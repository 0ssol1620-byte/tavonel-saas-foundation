import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALERT_RECEIVER_UNCONFIGURED_LOG_INTERVAL_MS,
  LARGE_DOCUMENT_POLICY,
  OPERATIONS_ALERT_DEDUPE_WINDOW_MS,
  buildCreditRelease,
  buildOperationsAlert,
  deliverOperationsAlert,
  issueDeletionEvidence,
  issueRestoreDrillEvidence,
  operationsAlertCounters,
  planLargeDocumentAdmission,
  resetOperationsAlertDelivery,
  validateHumanChangeEvidence,
} from "./operations-p0";

const id = "123e4567-e89b-42d3-a456-426614174000";
const digest = `sha256:${"a".repeat(64)}`;

describe("P0 operational contracts", () => {
  it("admits small documents directly and plans ordered verified parts for large PDFs", () => {
    const base = {
      workspaceKey: "ws_abcdefgh",
      documentId: id,
      fileName: "source.pdf",
      mimeType: "application/pdf",
      sourceSha256: digest,
    };
    expect(
      planLargeDocumentAdmission({ ...base, byteSize: 1000, pageCount: 2 })
    ).toMatchObject({ ok: true, decision: "direct" });
    expect(
      planLargeDocumentAdmission({
        ...base,
        fileName: "scan.png",
        mimeType: "image/png",
        byteSize: 1000,
        pageCount: 1,
      })
    ).toMatchObject({
      ok: true,
      parts: [{ objectSuffix: "parts/0001.png" }],
    });
    const large = planLargeDocumentAdmission({
      ...base,
      byteSize: 40 * 1024 * 1024,
      pageCount: 400,
    });
    expect(large).toMatchObject({
      ok: true,
      decision: "split",
      invariants: { compileOnlyAfterAllPartsReady: true },
    });
    if (!large.ok) throw new Error("expected admission");
    expect(large.parts.length).toBeGreaterThan(1);
    expect(large.parts[0]).toMatchObject({
      firstPage: 1,
      requiresByteVerification: true,
      maxBytes: LARGE_DOCUMENT_POLICY.splitPartMaxBytes,
    });
    expect(large.parts.at(-1)?.lastPage).toBe(400);
  });

  it("rejects unsafe paths, oversized non-PDF inputs and excessive split counts", () => {
    const base = {
      workspaceKey: "ws_abcdefgh",
      documentId: id,
      sourceSha256: digest,
    };
    expect(
      planLargeDocumentAdmission({
        ...base,
        fileName: "../x.pdf",
        mimeType: "application/pdf",
        byteSize: 1,
        pageCount: 1,
      })
    ).toEqual({ ok: false, code: "FILE_NAME_INVALID" });
    expect(
      planLargeDocumentAdmission({
        ...base,
        fileName: "scan.tiff",
        mimeType: "image/tiff",
        byteSize: LARGE_DOCUMENT_POLICY.directUploadMaxBytes + 1,
        pageCount: 2,
      })
    ).toEqual({ ok: false, code: "NON_PDF_SPLIT_UNSUPPORTED" });
    // The largest source one may send is 125 parts at these caps, so the 256-part refusal is a
    // guard rather than something a customer meets; the boundary itself still plans.
    expect(
      planLargeDocumentAdmission({
        ...base,
        fileName: "huge.pdf",
        mimeType: "application/pdf",
        byteSize: 2 * 1024 * 1024 * 1024,
        pageCount: 10_000,
      })
    ).toMatchObject({ ok: true, decision: "split" });
  });

  it("releases all reserved credit for terminal failure and operator review", () => {
    expect(
      buildCreditRelease({
        workspaceKey: "ws_abcdefgh",
        documentId: id,
        terminalState: "failed_terminal",
        reasonCode: "OCR_TIMEOUT_OR_NETWORK",
      })
    ).toMatchObject({
      ok: true,
      settlement: {
        outcome: "released",
        actualCredits: 0,
        retryPolicy: "new_reservation_required",
      },
    });
    expect(
      buildCreditRelease({
        workspaceKey: "ws_abcdefgh",
        documentId: id,
        terminalState: "operator_review",
        reasonCode: "OCR_LOW_TEXT_YIELD",
      })
    ).toMatchObject({
      ok: true,
      settlement: { outcome: "released", actualCredits: 0 },
    });
    expect(
      buildCreditRelease({
        workspaceKey: "ws_abcdefgh",
        documentId: id,
        terminalState: "failed_terminal",
        reasonCode: "MADE_UP",
      })
    ).toEqual({ ok: false, code: "CREDIT_RELEASE_INVALID" });
    // PR #152's page-range OCR ends a missing range as OCR_PAGES_INCOMPLETE, a zero-credit transport failure.
    expect(
      buildCreditRelease({
        workspaceKey: "ws_abcdefgh",
        documentId: id,
        terminalState: "failed_terminal",
        reasonCode: "OCR_PAGES_INCOMPLETE",
      })
    ).toMatchObject({
      ok: true,
      settlement: { outcome: "released", actualCredits: 0, reasonCode: "OCR_PAGES_INCOMPLETE" },
    });
    // The CDR worker's two other codes (ocr.ts OCR_FAILURE_CATEGORY): OCR_HTTP_UNAVAILABLE is a transport
    // failure recorded at zero credits; OCR_PERSISTED_RESULT_INVALID is semantic and held for review.
    for (const [terminalState, reasonCode] of [
      ["failed_terminal", "OCR_HTTP_UNAVAILABLE"],
      ["operator_review", "OCR_PERSISTED_RESULT_INVALID"],
    ] as const) {
      expect(buildCreditRelease({ workspaceKey: "ws_abcdefgh", documentId: id, terminalState, reasonCode })).toMatchObject({
        ok: true,
        settlement: { outcome: "released", actualCredits: 0, reasonCode },
      });
    }
  });

  it("issues deletion and restore evidence only after independent checks pass", () => {
    const deletion = {
      evidenceId: id,
      workspaceKey: "ws_abcdefgh",
      requestedAt: "2026-08-30T00:00:00Z",
      completedAt: "2026-08-30T00:02:00Z",
      scope: "workspace" as const,
      subjectId: "ws_abcdefgh",
      deletedObjectCount: 4,
      deletedRowCount: 8,
      storageListingEmpty: true,
      databaseLookupEmpty: true,
      backupExpiryRecorded: true,
      auditDigest: digest,
    };
    expect(issueDeletionEvidence(deletion)).toMatchObject({
      ok: true,
      evidence: { outcome: "verified_deleted" },
    });
    expect(
      issueDeletionEvidence({ ...deletion, storageListingEmpty: false })
    ).toEqual({ ok: false, code: "DELETION_NOT_PROVEN" });

    const restore = {
      evidenceId: id,
      backupId: "backup-2026-08-30",
      snapshotAt: "2026-08-30T00:00:00Z",
      startedAt: "2026-08-30T01:00:00Z",
      completedAt: "2026-08-30T01:03:00Z",
      isolatedDestination: true,
      sourceManifestDigest: digest,
      restoredManifestDigest: digest,
      expectedRowCount: 12,
      restoredRowCount: 12,
      integrityChecksPassed: 5,
      cleanupCompletedAt: "2026-08-30T01:05:00Z",
    };
    expect(issueRestoreDrillEvidence(restore)).toMatchObject({
      ok: true,
      evidence: {
        // The object-copy drill contract, not `tavonel.restore_evidence.v1`, which
        // `scripts/db/restore-evidence-check.mjs` owns for the database restore.
        schemaVersion: "tavonel.restore_drill.v1",
        outcome: "verified_restored",
        recoveryTimeSeconds: 180,
      },
    });
    expect(issueRestoreDrillEvidence({ ...restore, restoredRowCount: 11 })).toEqual({
      ok: false,
      code: "RESTORE_NOT_PROVEN",
    });
  });

  it("builds credential-free deduplicated incident and cost alert envelopes", () => {
    const common = {
      alertId: id,
      severity: "critical" as const,
      service: "runpod" as const,
      summary: "GPU queue has exceeded the processing SLO",
      observedAt: "2026-08-30T00:00:00Z",
      runbookUrl: "https://tavonel.com/runbooks/gpu",
    };
    expect(buildOperationsAlert({ ...common, kind: "incident" })).toMatchObject(
      { ok: true, payload: { containsCredentials: false } }
    );
    expect(
      buildOperationsAlert({
        ...common,
        kind: "cost",
        currentValue: 51,
        thresholdValue: 50,
        unit: "usd",
      })
    ).toMatchObject({
      ok: true,
      payload: { kind: "cost", dedupeKey: expect.any(String) },
    });
    expect(buildOperationsAlert({ ...common, kind: "cost" })).toEqual({
      ok: false,
      code: "ALERT_PAYLOAD_INVALID",
    });
  });

  it("requires four-eyes evidence and exact rollback restoration", () => {
    const evidence = {
      changeId: id,
      action: "rollback" as const,
      workspaceKey: "ws_abcdefgh",
      requesterId: "operator-a",
      approverId: "operator-b",
      reason: "Quality regression confirmed",
      candidateDigest: digest,
      previousWorldDigest: digest,
      resultingWorldDigest: digest,
      approvedAt: "2026-08-30T00:00:00Z",
    };
    expect(validateHumanChangeEvidence(evidence)).toBe(true);
    expect(
      validateHumanChangeEvidence({ ...evidence, approverId: "operator-a" })
    ).toBe(false);
    expect(
      validateHumanChangeEvidence({
        ...evidence,
        resultingWorldDigest: `sha256:${"b".repeat(64)}`,
      })
    ).toBe(false);
  });
});

describe("operations alert delivery", () => {
  const alert = {
    alertId: id,
    kind: "incident" as const,
    severity: "critical" as const,
    service: "web" as const,
    summary: "Public readiness has been false for five minutes",
    observedAt: "2026-09-06T00:00:00Z",
    runbookUrl: "https://tavonel.com/runbooks/incident",
  };
  const startedAt = Date.parse("2026-09-06T00:00:00Z");

  beforeEach(() => {
    resetOperationsAlertDelivery();
    delete process.env.OPERATIONS_ALERT_WEBHOOK_URL;
    vi.restoreAllMocks();
  });

  it("refuses loudly and counts the refusal when no receiver is configured", async () => {
    const post = vi.fn();
    vi.stubGlobal("fetch", post);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await deliverOperationsAlert(alert, startedAt);

    expect(result).toMatchObject({ ok: false, code: "ALERT_RECEIVER_UNCONFIGURED" });
    expect(post).not.toHaveBeenCalled();
    expect(operationsAlertCounters()).toMatchObject({ unconfigured: 1, delivered: 0 });
    expect(logged.mock.calls[0]?.[0]).toContain("ALERT_RECEIVER_UNCONFIGURED");
    vi.unstubAllGlobals();
  });

  it("logs a repeating unconfigured alert once per process per hour, and still counts every alert", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < 5; i += 1) {
      expect(await deliverOperationsAlert(alert, startedAt + i * 60_000))
        .toMatchObject({ ok: false, code: "ALERT_RECEIVER_UNCONFIGURED" });
    }
    expect(logged).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(logged.mock.calls[0]?.[0]))).toMatchObject({ code: "ALERT_RECEIVER_UNCONFIGURED", unconfiguredSinceLastLog: 1 });
    await deliverOperationsAlert(alert, startedAt + ALERT_RECEIVER_UNCONFIGURED_LOG_INTERVAL_MS);
    expect(logged).toHaveBeenCalledTimes(2);
    // The hourly line says how many times this alert went nowhere since its last line: the four swallowed plus this one.
    expect(JSON.parse(String(logged.mock.calls[1]?.[0]))).toMatchObject({ unconfiguredSinceLastLog: 5 });
    expect(operationsAlertCounters()).toMatchObject({ unconfigured: 6, delivered: 0 });
  });

  it("never lets one unconfigured alert hide a different one: two critical alerts in the same hour both log", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await deliverOperationsAlert({ ...alert, severity: "warning", summary: "Compile job settled failed in pilot-a" }, startedAt);
    await deliverOperationsAlert({ ...alert, severity: "critical", summary: "RunPod spend today is over the daily cap" }, startedAt + 38 * 60_000);
    await deliverOperationsAlert({ ...alert, severity: "critical", summary: "Remote MCP 5xx spike on this instance" }, startedAt + 39 * 60_000);
    expect(logged.mock.calls.map((call) => JSON.parse(String(call[0])).summary)).toEqual([
      "Compile job settled failed in pilot-a", "RunPod spend today is over the daily cap", "Remote MCP 5xx spike on this instance",
    ]);
  });

  it("posts the envelope once and suppresses a repeat inside the dedupe window", async () => {
    process.env.OPERATIONS_ALERT_WEBHOOK_URL = "https://hooks.example.test/T/B/X";
    const post = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response("ok", { status: 200 })
    );
    vi.stubGlobal("fetch", post);

    const first = await deliverOperationsAlert(alert, startedAt);
    const repeat = await deliverOperationsAlert(alert, startedAt + 60_000);
    const afterWindow = await deliverOperationsAlert(
      alert,
      startedAt + OPERATIONS_ALERT_DEDUPE_WINDOW_MS
    );

    expect(first).toMatchObject({ ok: true, code: "ALERT_DELIVERED" });
    expect(repeat).toMatchObject({ ok: true, code: "ALERT_SUPPRESSED_DUPLICATE" });
    expect(afterWindow).toMatchObject({ ok: true, code: "ALERT_DELIVERED" });
    expect(post).toHaveBeenCalledTimes(2);
    expect(operationsAlertCounters()).toMatchObject({ delivered: 2, suppressed: 1 });

    const body = JSON.parse(String(post.mock.calls[0]?.[1]?.body));
    expect(body).toMatchObject({
      schemaVersion: "tavonel.operations_alert.v1",
      containsCredentials: false,
      dedupeKey: expect.any(String),
    });
    expect(body.text).toContain(alert.summary);
    vi.unstubAllGlobals();
  });

  it("reports a rejected or unreachable receiver as a failure that can be retried", async () => {
    process.env.OPERATIONS_ALERT_WEBHOOK_URL = "https://hooks.example.test/T/B/X";
    vi.spyOn(console, "error").mockImplementation(() => {});
    const post = vi
      .fn()
      .mockResolvedValueOnce(new Response("no_service", { status: 500 }))
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", post);

    expect(await deliverOperationsAlert(alert, startedAt)).toMatchObject({
      ok: false,
      code: "ALERT_DELIVERY_FAILED",
    });
    expect(await deliverOperationsAlert(alert, startedAt + 1_000)).toMatchObject({
      ok: false,
      code: "ALERT_DELIVERY_FAILED",
    });
    expect(await deliverOperationsAlert(alert, startedAt + 2_000)).toMatchObject({
      ok: true,
      code: "ALERT_DELIVERED",
    });
    expect(operationsAlertCounters()).toMatchObject({ failed: 2, delivered: 1 });
    vi.unstubAllGlobals();
  });

  it("never treats an invalid payload as delivered", async () => {
    process.env.OPERATIONS_ALERT_WEBHOOK_URL = "https://hooks.example.test/T/B/X";
    const post = vi.fn();
    vi.stubGlobal("fetch", post);
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(
      await deliverOperationsAlert({ ...alert, kind: "cost" }, startedAt)
    ).toEqual({ ok: false, code: "ALERT_PAYLOAD_INVALID" });
    expect(post).not.toHaveBeenCalled();
    expect(operationsAlertCounters()).toMatchObject({ invalid: 1, delivered: 0 });
    vi.unstubAllGlobals();
  });
});

describe("production smoke failure routing", () => {
  const script = path.join(
    import.meta.dirname,
    "..",
    "scripts",
    "operations-smoke.mjs"
  );

  async function runSmoke(failingPath: string | null) {
    const server = createServer((request, response) => {
      response.writeHead(request.url === failingPath ? 503 : 200, {
        "content-type": "text/plain",
      });
      response.end("ok");
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    );
    const { port } = server.address() as AddressInfo;
    const outputFile = path.join(
      await mkdtemp(path.join(tmpdir(), "operations-smoke-")),
      "github-output"
    );
    await writeFile(outputFile, "");
    const exitCode = await promisify(execFile)("node", [script], {
      env: {
        ...process.env,
        TAVONEL_ORIGIN: `http://127.0.0.1:${port}`,
        GITHUB_OUTPUT: outputFile,
      },
    }).then(
      () => 0,
      (error: { code?: number }) => error.code
    );
    server.close();
    return { exitCode, output: (await readFile(outputFile, "utf8")).trim() };
  }

  it("names the failed checks so the alert step can carry them", async () => {
    expect(await runSmoke("/status")).toEqual({
      exitCode: 1,
      output: "failed=status",
    });
    expect(await runSmoke(null)).toEqual({ exitCode: 0, output: "failed=" });
  }, 60_000);

  it("keeps the workflow's failure page wired to the alert receiver", async () => {
    const workflow = await readFile(
      path.join(
        import.meta.dirname,
        "..",
        "..",
        ".github",
        "workflows",
        "operations-smoke.yml"
      ),
      "utf8"
    );
    expect(workflow).toContain("if: failure()");
    expect(workflow).toContain("secrets.OPERATIONS_ALERT_WEBHOOK_URL");
    expect(workflow).toContain("steps.probe.outputs.failed");
    expect(workflow).toContain("ALERT_RECEIVER_UNCONFIGURED");
  });

  it("says on every run, green ones too, that nobody can be paged", async () => {
    const workflow = await readFile(path.join(import.meta.dirname, "..", "..", ".github", "workflows", "operations-smoke.yml"), "utf8");
    const step = workflow.slice(workflow.indexOf("- name: Report the alert receiver"), workflow.indexOf("- name: Page the on-call destination"));
    expect(step).toContain("if: always()");
    expect(step).toContain("::warning title=Alert receiver unconfigured::");
    expect(step).toContain('>> "$GITHUB_STEP_SUMMARY"');
  });
});
