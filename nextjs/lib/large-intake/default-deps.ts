import { authorizeFoundationRequest } from "../developer-auth";
import { getFoundationBillingAccount } from "../billing-store";
import { readR2SignerEnv } from "../r2-synthetic-canary";
import { intakePricingFingerprint } from "../usage-pricing";
import { largeIntakeAdvisoryQuoteOk, splitterAvailable } from "./flags";
import type { RouteDeps } from "./handlers";
import { openWorkspaceSource } from "./range-reader";
import { supabaseRunStore } from "./run-store";
import { supabaseWorkerStore } from "./run-worker-store";

/*
  The production wiring for the three /api/intake routes. Kept out of handlers.ts so the handlers (and
  every test of them) import no session, billing or storage module.

  `creditsLeft` is the billing account's credit balance: the credits the workspace can still spend, with
  no overage added. Nothing here reads a plan name or a price. An account that cannot be read refuses
  the call (503), it is not treated as an empty allowance or a full one.
*/
export function defaultRouteDeps(): RouteDeps {
  return {
    store: supabaseRunStore(),
    authorize: async (request) => {
      const auth = await authorizeFoundationRequest(request, "documents:intake", "observer");
      if (!auth.ok) return { ok: false, code: auth.code, status: auth.status };
      const { workspaceKey, userId, workspaceRole, accessSource } = auth.principal;
      return { ok: true, principal: { workspaceKey, userId, workspaceRole, ...(accessSource ? { accessSource } : {}) } };
    },
    openSource: async (workspaceKey, key, budgetBytes, deadlineAt) => {
      const env = readR2SignerEnv();
      if (!env) return { ok: false, code: "SOURCE_READ_FAILED" };
      return openWorkspaceSource({ env, workspaceKey, key, budget: { maxBytes: Math.max(budgetBytes, 0) }, deadlineAt });
    },
    readAllowance: async (principal) => {
      const account = await getFoundationBillingAccount(principal.workspaceKey, principal.userId);
      if (!account.ok) return { ok: false, code: "LARGE_INTAKE_ALLOWANCE_UNAVAILABLE", status: 503 };
      return { ok: true, creditsLeft: Math.max(0, Math.floor(account.account.creditBalance)), billingHold: account.account.billingHold, upgradeUrl: "/pricing" };
    },
    // WO-LI-6. No executor is bound: a worker turn answers EXECUTOR_UNAVAILABLE until a processor binding exists. The lease
    // holder is new per request; a crashed holder's lease lapses by itself (TURN_LEASE_SECONDS).
    worker: {
      store: supabaseWorkerStore(),
      executor: null,
      readCredits: async (workspaceKey, userId) => {
        const account = await getFoundationBillingAccount(workspaceKey, userId);
        if (!account.ok) return { ok: false, code: "LARGE_INTAKE_ALLOWANCE_UNAVAILABLE", status: 503 };
        return { ok: true, creditsLeft: Math.max(0, Math.floor(account.account.creditBalance)), billingHold: account.account.billingHold };
      },
      holder: `w-${crypto.randomUUID()}`,
    },
    pricingFingerprint: () => intakePricingFingerprint(),
    splitterAvailable: () => splitterAvailable(),
    advisoryQuoteOk: () => largeIntakeAdvisoryQuoteOk(),
    now: () => Date.now(),
  };
}
