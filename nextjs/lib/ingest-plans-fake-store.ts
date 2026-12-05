/*
  WO-CN-06 — test support only: an in-memory stand-in for the RPCs of migration 20261201000100, answering in the order the SQL checks
  them. It is imported by lib/ingest-plans.test.ts and by the route tests and by nothing that ships. The SQL itself is proven by
  supabase/tests/ingest_plans.sql; this proves the TypeScript half against the same refusals.
*/

export type FakeGrant = {
  live: boolean; routePolicy: string; actions: string[]; maxFiles: number; usedFiles: number; maxCredits: number; maxCreditsPerPlan: number;
  usedCredits: number; usedBytes: number; maxBytes: number; shareWithAgent: string;
};
export type FakeRow = {
  planId: string; grantId: string; workspaceKey: string; clientKey: string; state: string; expired: boolean; plan: unknown; manifestDigest: string;
  itemCount: number; cloudItemCount: number; order: string; consents: unknown; issuedDigest: string | null; issuedAtMs: number | null;
  pricingFingerprint: string | null; quote: unknown; approval: unknown; approvedFiles: number; approvedBytes: number; approvedCredits: number;
};
export type FakeIngestStore = {
  grant: FakeGrant;
  rows: Map<string, FakeRow>;
  rpcs: Array<{ name: string; body: Record<string, unknown> }>;
  /** Runs inside the consume RPC just before its checks: a revoke or a tightened limit that lands between the read and the last word. */
  beforeConsume: (() => void) | null;
  answer: (name: string, args: Record<string, unknown>) => Response;
  reset: () => void;
  /** How many digests have been spent. */
  consumed: () => number;
};

const pgError = (message: string, status = 400) => Response.json({ code: "P0001", message }, { status });
const OPEN = ["draft", "proposed"];
const DONE = ["approved", "transferring", "paused", "complete"];

/** The three independent guards of consume-once, named so a suite can remove one and see a test fail (the mutants of lib/ingest-plans-consume-once.test.ts). */
export type ConsumeGuard = "consumed_state" | "open_state" | "digest_key";

export function makeFakeIngestStore(who: { workspaceKey: string; grantId: string; userId: string }, options: { disable?: readonly ConsumeGuard[] } = {}): FakeIngestStore {
  const off = new Set(options.disable ?? []);
  const freshGrant = (): FakeGrant => ({
    live: true, routePolicy: "cloud_allowed", actions: ["list_metadata", "upload_for_processing"], maxFiles: 100, usedFiles: 0, maxCredits: 100_000,
    maxCreditsPerPlan: 50_000, usedCredits: 0, usedBytes: 0, maxBytes: 10 ** 9, shareWithAgent: "aggregates",
  });
  let seq = 0;
  const consumed = new Set<string>();
  const store: FakeIngestStore = {
    grant: freshGrant(), rows: new Map(), rpcs: [], beforeConsume: null,
    consumed: () => consumed.size,
    reset() { store.grant = freshGrant(); store.rows.clear(); consumed.clear(); store.rpcs.length = 0; seq = 0; },
    answer(name, a) {
      store.rpcs.push({ name, body: a });
      const g = store.grant;
      const view = () => ({ live: g.live, routePolicy: g.routePolicy, actions: g.actions, maxFiles: g.maxFiles, usedFiles: g.usedFiles, maxCredits: g.maxCredits,
        maxCreditsPerPlan: g.maxCreditsPerPlan, usedCredits: g.usedCredits, shareWithAgent: g.shareWithAgent });
      switch (name) {
        case "create_foundation_ingest_plan": {
          if (!g.live || a.p_grant_id !== who.grantId) return pgError("source_grant_not_live");
          const same = [...store.rows.values()].find((r) => r.grantId === a.p_grant_id && r.clientKey === a.p_client_key);
          if (same) return same.manifestDigest !== a.p_manifest_digest ? pgError("ingest_plan_idempotency_conflict") : Response.json({ planId: same.planId, state: same.state, created: false });
          if ([...store.rows.values()].filter((r) => OPEN.includes(r.state)).length >= (a.p_open_limit as number)) return pgError("ingest_plan_limit");
          seq += 1;
          const row: FakeRow = {
            planId: `4${String(seq).padStart(7, "0")}-a3cc-4a09-b92d-9c86b58901a1`, grantId: who.grantId, workspaceKey: String(a.p_workspace_key), clientKey: String(a.p_client_key),
            state: "draft", expired: false, plan: a.p_plan, manifestDigest: String(a.p_manifest_digest), itemCount: a.p_item_count as number,
            cloudItemCount: a.p_cloud_item_count as number, order: String(a.p_order), consents: null, issuedDigest: null, issuedAtMs: null, pricingFingerprint: null,
            quote: null, approval: null, approvedFiles: 0, approvedBytes: 0, approvedCredits: 0,
          };
          store.rows.set(row.planId, row);
          return Response.json({ planId: row.planId, state: "draft", created: true });
        }
        case "read_foundation_ingest_plan": {
          const row = store.rows.get(String(a.p_plan_id));
          if (!row || row.workspaceKey !== a.p_workspace_key || (a.p_grant_id !== null && row.grantId !== a.p_grant_id)) return Response.json(null);
          return Response.json({ ...row, grant: view(), createdAt: "2026-12-06T12:00:00+00:00", expiresAt: "2026-12-07T12:00:00+00:00", approvedAt: row.state === "approved" ? "2026-12-06T12:05:00+00:00" : null });
        }
        case "list_foundation_ingest_plans":
          return Response.json([...store.rows.values()].map((r) => ({
            planId: r.planId, grantId: r.grantId, deviceLabel: "Work laptop", state: r.state, expired: r.expired, itemCount: r.itemCount, cloudItemCount: r.cloudItemCount,
            quoted: r.issuedDigest !== null, createdAt: "2026-12-06T12:00:00+00:00", expiresAt: "2026-12-07T12:00:00+00:00", approvedAt: null,
          })));
        case "store_foundation_ingest_quote": {
          const row = store.rows.get(String(a.p_plan_id));
          if (!row || row.workspaceKey !== a.p_workspace_key) return pgError("ingest_plan_not_found");
          if (!g.live) return pgError("source_grant_not_live");
          if (!OPEN.includes(row.state) || row.expired) return pgError("ingest_plan_not_open");
          Object.assign(row, { state: "proposed", consents: a.p_consents, order: a.p_order, issuedDigest: a.p_issued_digest, issuedAtMs: a.p_issued_at_ms, pricingFingerprint: a.p_pricing_fingerprint, quote: a.p_quote });
          return Response.json({ planId: row.planId, state: "proposed" });
        }
        case "consume_foundation_ingest_quote": {
          store.beforeConsume?.();
          const row = store.rows.get(String(a.p_plan_id));
          if (!row || row.workspaceKey !== a.p_workspace_key) return pgError("ingest_plan_not_found");
          if (!g.live) return pgError("source_grant_not_live");
          if (a.p_actor_user_id !== who.userId) return pgError("api_key_authorization_changed");
          if (g.routePolicy !== "cloud_allowed") return pgError("source_grant_not_cloud");
          if (!off.has("consumed_state") && DONE.includes(row.state)) return pgError("ingest_quote_consumed");
          if (!off.has("open_state") && (row.state !== "proposed" || row.expired)) return pgError("ingest_plan_not_open");
          if (row.issuedDigest !== a.p_expected_digest) return pgError("ingest_quote_stale");
          if (!off.has("digest_key") && consumed.has(String(a.p_expected_digest))) return pgError("ingest_quote_consumed");
          const files = a.p_files as number, bytes = a.p_bytes as number, credits = a.p_credits as number;
          if (credits > g.maxCreditsPerPlan || g.usedFiles + files > g.maxFiles || g.usedBytes + bytes > g.maxBytes || g.usedCredits + credits > g.maxCredits) return pgError("envelope_exceeded");
          consumed.add(String(a.p_expected_digest));
          g.usedFiles += files; g.usedBytes += bytes; g.usedCredits += credits;
          Object.assign(row, { state: "approved", approval: a.p_approval, approvedFiles: files, approvedBytes: bytes, approvedCredits: credits });
          return Response.json({ planId: row.planId, state: "approved", approvedFiles: files, approvedBytes: bytes, approvedCredits: credits });
        }
        case "foundation_ingest_plan_commitments": {
          const open = [...store.rows.values()].filter((r) => r.workspaceKey === a.p_workspace_key && ["approved", "transferring", "paused"].includes(r.state));
          return Response.json({ credits: open.reduce((n, r) => n + r.approvedCredits, 0), plans: open.length });
        }
        case "withdraw_foundation_ingest_plans_of_grant": {
          let n = 0;
          for (const r of store.rows.values()) if (r.grantId === a.p_grant_id && OPEN.includes(r.state)) { r.state = "withdrawn"; n += 1; }
          return Response.json({ withdrawn: n });
        }
        case "withdraw_all_foundation_ingest_plans": {
          let n = 0;
          for (const r of store.rows.values()) if (OPEN.includes(r.state)) { r.state = "withdrawn"; n += 1; }
          return Response.json({ withdrawn: n });
        }
        default: return pgError("unknown rpc", 404);
      }
    },
  };
  return store;
}
