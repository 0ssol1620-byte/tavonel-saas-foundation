import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  deletedSentence, deleteSentence, executeDeletion, isDeletableUploadId, planDeletion, roleMayDelete, SourceDeleteView,
  type DeleteState, type DeletionPlan,
} from "../components/source-delete-control";

/*
  The delete control on a source's row. Its two requests are plain functions taking `send`, and each
  phase is rendered on its own (no browser here).
*/

const ID = "00000000-0000-4000-8000-000000000001";
const PATH = `/api/documents/${ID}/lifecycle`;
const SHA = `sha256:${"a".repeat(64)}`;
const plan = (blockedBy: string[] = []): DeletionPlan => ({
  objects: [{}, {}], totalBytes: 2_500_000, manifestSha256: SHA, deletion: { executable: blockedBy.length === 0, blockedBy },
});
const answer = (status: number, body: Record<string, unknown>) => vi.fn(async (_path: string, _body: Record<string, unknown>) => ({ status, body }));
const render = (state: DeleteState) => renderToStaticMarkup(createElement(SourceDeleteView, { name: "report.pdf", state, onAsk: vi.fn(), onConfirm: vi.fn(), onCancel: vi.fn() }));
const plain = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const message = (step: Awaited<ReturnType<typeof planDeletion>>) => step.kind === "state" && step.state.phase === "error" ? step.state.message : "";

describe("who and what can be deleted", () => {
  it("hides delete from a member and leaves an unread role to the server", () => {
    expect(["owner", "admin", null].map(roleMayDelete)).toEqual([true, true, true]);
    expect(roleMayDelete("member")).toBe(false);
  });

  it("offers it for upload ids only", () => {
    expect(isDeletableUploadId(ID)).toBe(true);
    expect(isDeletableUploadId("doc-drive-1")).toBe(false);
    expect(isDeletableUploadId("local-1")).toBe(false);
  });
});

describe("the confirm flow", () => {
  it("starts as one Delete button", () => {
    const html = render({ phase: "idle" });
    expect(plain(html)).toBe("Delete");
    expect(html).toContain('aria-label="Delete report.pdf"');
  });

  it("the first press only asks for a plan, and shows it before anything is deleted", async () => {
    const send = answer(200, { code: "OK", plan: plan() });
    const step = await planDeletion(ID, send);
    expect(send).toHaveBeenCalledExactlyOnceWith(PATH, { mode: "dry_run" });
    expect(step).toEqual({ kind: "state", state: { phase: "confirm", plan: plan() } });

    const text = plain(render({ phase: "confirm", plan: plan() }));
    expect(text).toContain("Delete report.pdf? This cannot be undone.");
    expect(text).toContain("2 stored files (2.5 MB)");
    expect(text).toContain("Compiled Worlds that include this source stop being served");
    expect(text).toContain("Cancel Delete permanently");
  });

  it("confirming sends the shown plan's digest, and only a scheduled or recorded answer is a success", async () => {
    const eligibleAt = "2027-01-22T00:00:00.000Z";
    const send = answer(202, { code: "CUSTOMER_SOURCE_DELETION_SCHEDULED", deletion: { eligibleAt } });
    expect(await executeDeletion(ID, plan(), send)).toEqual({ kind: "deleted", eligibleAt });
    expect(send).toHaveBeenCalledExactlyOnceWith(PATH, { mode: "execute", confirmManifestSha256: SHA });
    expect((await executeDeletion(ID, plan(), answer(200, { code: "CUSTOMER_SOURCE_DELETION_ALREADY_RECORDED" }))).kind).toBe("deleted");
    expect((await executeDeletion(ID, plan(), answer(200, { code: "OK" }))).kind).toBe("state");
    expect(deletedSentence("report.pdf", eligibleAt)).toContain("eligible for physical removal on");
    expect(deletedSentence("report.pdf", null)).toContain("removed later, not immediately");
  });

  it("locks both buttons while the deletion is travelling", () => {
    const html = render({ phase: "deleting", plan: plan() });
    expect(html.match(/<button[^>]*disabled/g)).toHaveLength(2);
  });
});

describe("errors", () => {
  it("shows a refusal as an alert and keeps Delete available to retry", () => {
    const html = render({ phase: "error", message: deleteSentence("WORKSPACE_MANAGER_REQUIRED", 403) });
    expect(html).toContain('role="alert"');
    expect(plain(html)).toContain("Only a workspace owner or administrator can delete sources.");
    expect(plain(html)).toContain("Delete");
  });

  it("never offers the confirm when the plan is blocked or unreadable", async () => {
    expect(message(await planDeletion(ID, answer(200, { code: "OK", plan: plan(["SOURCE_LEGAL_HOLD_ACTIVE"]) })))).toContain("legal hold");
    expect(message(await planDeletion(ID, answer(403, { code: "WORKSPACE_MANAGER_REQUIRED" })))).toContain("owner or administrator");
    expect(message(await planDeletion(ID, answer(503, { code: "SIGNER_NOT_CONFIGURED" })))).toContain("(Reference SIGNER_NOT_CONFIGURED.)");
    expect(message(await planDeletion(ID, vi.fn(async () => { throw new Error("offline"); })))).toContain("Nothing was deleted.");
  });

  it("names a changed manifest and a connector source", async () => {
    expect(message(await executeDeletion(ID, plan(), answer(409, { code: "CUSTOMER_SOURCE_MANIFEST_CHANGED" })))).toContain("changed while you were deciding");
    expect(message(await executeDeletion(ID, plan(), answer(409, { code: "CUSTOMER_SOURCE_CONNECTOR_BOUND" })))).toContain("connected system");
  });

  it("does not claim nothing happened when the confirm's answer was lost", async () => {
    const lost = message(await executeDeletion(ID, plan(), vi.fn(async () => { throw new Error("offline"); })));
    expect(lost).toContain("could not confirm whether the deletion was recorded");
    expect(lost).not.toContain("Nothing was deleted");
    expect(message(await executeDeletion(ID, plan(), answer(503, { code: "CUSTOMER_SOURCE_DELETE_STORE_FAILED" })))).toContain("could not confirm");
  });
});
