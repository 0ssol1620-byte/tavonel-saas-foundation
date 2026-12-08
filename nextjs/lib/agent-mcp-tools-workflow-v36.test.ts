import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { guard, scopeRefusal, activeWorld } = vi.hoisted(() => ({
  guard: vi.fn(), scopeRefusal: vi.fn(), activeWorld: vi.fn(),
}));

vi.mock("@/lib/agent-mcp-tools-guard", () => ({
  guarded: (_name: string, _available: (workspaceKey: string) => boolean, handler: unknown) => {
    guard();
    return handler;
  },
}));
vi.mock("@/lib/member-source-scope", () => ({
  memberCollectionScopeRefusal: scopeRefusal,
  SCOPE_DENIED: { code: "MEMBER_SOURCE_SCOPE_DENIED", status: 403 },
}));
vi.mock("@/lib/world-store", () => ({ getFoundationActiveWorld: activeWorld }));
vi.mock("@/lib/agent-mcp-tools", () => ({

    READ: { readOnlyHint: true, openWorldHint: false },
    exact: (args: unknown, required: readonly string[]) => {
      if (!args || typeof args !== "object" || Array.isArray(args)) return null;
      const record = args as Record<string, unknown>;
      if (Object.keys(record).some((key) => !required.includes(key))) return null;
      return required.every((key) => Object.hasOwn(record, key)) ? record : null;
    },
    object: (properties: Record<string, unknown>, required: readonly string[] = []) => ({ type: "object", properties, required }),
    refuse: (code: string) => ({ ok: false, code }),
    UNAVAILABLE: { ok: false, code: "UNAVAILABLE" },
    READ_FAILED: { ok: false, code: "NOT_FOUND", decidingReadFailed: true },
  }));

import { WORKFLOW_V36_AGENT_TOOLS, workflowV36AgentToolsFor } from "@/lib/agent-mcp-tools-workflow-v36";

/* request_activation reads the revision a request must name, and answers where the person acts. It activates nothing. */

const WORKSPACE = "pilot-969dc192daa24119";
const COLLECTION = "collection-cccc";
const PRINCIPAL = {
  kind: "agent" as const, workspaceKey: WORKSPACE, userId: "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a",
  keyId: "key-1", grantId: "grant-1", scopes: [] as const, authorizationRevision: 2, workspaceRole: "owner" as const,
};
const context = { principal: PRINCIPAL, request: new Request("https://tavonel.test/api/agent-mcp", { method: "POST" }) };
const tool = WORKFLOW_V36_AGENT_TOOLS[0]!;
const call = (args: unknown) => tool.handler(context, args);

beforeEach(() => {
  process.env.TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED = "true";
  scopeRefusal.mockResolvedValue(null);
  activeWorld.mockResolvedValue({ ok: true, world: { workspaceKey: WORKSPACE, collectionId: COLLECTION, manifestDigest: `sha256:${"a".repeat(64)}`, revision: 3, updatedAt: "2026-12-08T09:00:00.000Z", candidateObjectKey: "k", worldStateId: "w", coreOutputSha256: `sha256:${"b".repeat(64)}` } });
});

afterEach(() => {
  delete process.env.TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED;
  vi.clearAllMocks();
});

describe("request_activation", () => {
  it("is listed only while the workflow flag holds", () => {
    expect(workflowV36AgentToolsFor(WORKSPACE).map((entry) => entry.name)).toEqual(["request_activation"]);
    delete process.env.TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED;
    expect(workflowV36AgentToolsFor(WORKSPACE)).toEqual([]);
  });

  it("answers the current revision and says a matching request is ready for the person", async () => {
    const result = await call({ collectionId: COLLECTION, expectedRevision: 3 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output).toMatchObject({ collectionId: COLLECTION, expectedRevision: 3, currentRevision: 3, matches: true, performed: false, requiresPerson: true });
    expect(String((result.output as Record<string, unknown>).where)).toContain(COLLECTION);
  });

  it("says a stale revision is stale, without retrying or activating", async () => {
    const result = await call({ collectionId: COLLECTION, expectedRevision: 2 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output).toMatchObject({ matches: false, activation: "stale_request", performed: false });
  });

  it("treats revision 0 as the first activation, and any other missing pointer as unavailable", async () => {
    activeWorld.mockResolvedValue({ ok: false, code: "ACTIVE_WORLD_NOT_FOUND" });
    const first = await call({ collectionId: COLLECTION, expectedRevision: 0 });
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.output).toMatchObject({ currentRevision: 0, matches: true });

    activeWorld.mockResolvedValue({ ok: false, code: "WORLD_STORE_READ_FAILED" });
    expect(await call({ collectionId: COLLECTION, expectedRevision: 0 })).toMatchObject({ ok: false, code: "UNAVAILABLE" });
  });

  it("refuses a negative revision, an extra key and a collection outside the person's scope", async () => {
    expect(await call({ collectionId: COLLECTION, expectedRevision: -1 })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await call({ collectionId: COLLECTION, expectedRevision: 3, manifestDigest: "x" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    scopeRefusal.mockResolvedValue({ code: "MEMBER_SOURCE_SCOPE_DENIED", status: 403 });
    expect(await call({ collectionId: COLLECTION, expectedRevision: 3 })).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  it("does not activate: no write is made by the handler", async () => {
    await call({ collectionId: COLLECTION, expectedRevision: 3 });
    // The only store readers are the scope check and the active pointer; neither writes.
    expect(activeWorld).toHaveBeenCalledWith(WORKSPACE, COLLECTION);
    expect(scopeRefusal).toHaveBeenCalledTimes(1);
  });
});
