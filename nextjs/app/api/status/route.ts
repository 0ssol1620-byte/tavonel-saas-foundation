import { NextResponse } from "next/server";
import { activationPolicy } from "@/lib/activation-policy";
import { catalogConfigured, readPaddleBrowserConfig } from "@/lib/billing-catalog";
import { readBillingSecret } from "@/lib/billing-secrets";
import { readCommercialState } from "@/lib/commercial-state";
import { readExportSignerEnv } from "@/lib/export-signing";
import { readPaddleApiConfig } from "@/lib/paddle-api";
import { readProductCoreV2Env } from "@/lib/core-runtime-v2";
import { pageMeterCohortConfigured } from "@/lib/page-meter-cohort";
import { readPublicStatusV2 } from "@/lib/public-status";
import { FOUNDATION_R2_BUCKET, readR2SignerEnv } from "@/lib/r2-synthetic-canary";
import { readSupabaseAdminConfig } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic"; // SOTA 4-flag integration preview build

export function GET() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? "";
  const supabaseAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ?? "";
  const auth = supabaseUrl.startsWith("https://") && supabaseAnon
    ? "google_oauth_configured"
    : "not_configured";
  const commercial = readCommercialState();
  const publicStatus = readPublicStatusV2();
  const availableActions = publicStatus.availableActions;
  const sandbox = commercial.provider === "sandbox";
  const billingChecks = {
    webhook: Boolean(process.env.PADDLE_WEBHOOK_SECRET?.trim()),
    checkout: Boolean(readPaddleBrowserConfig()),
    api: Boolean(readPaddleApiConfig()),
    store: Boolean(readSupabaseAdminConfig()),
    // Same reader as the signers and verifiers: a value with surrounding whitespace reports as not configured.
    binding: readBillingSecret("FOUNDATION_BILLING_HMAC").ok,
    settlement: readBillingSecret("FOUNDATION_BILLING_SETTLEMENT_HMAC").ok,
    catalog: catalogConfigured(),
  };
  const billingConfigured = Object.values(billingChecks).every(Boolean);
  const billing = billingConfigured
    ? sandbox
      ? "sandbox_checkout_ready"
      : availableActions.purchasePlan.enabled
        ? "live_checkout_ready"
        : "live_launch_pending"
    : sandbox
      ? "sandbox_incomplete"
      : "live_incomplete";
  const signer = readR2SignerEnv();
  const r2 = signer && signer.bucket === FOUNDATION_R2_BUCKET ? "signer_configured" : "signer_not_configured";
  const signedExport = readExportSignerEnv() ? "signed_export_ready" : "signed_export_not_configured";
  const coreV2 = readProductCoreV2Env() ? "python_core_v2_configured" : "python_core_v2_not_configured";
  return NextResponse.json(
    {
      mode: "foundation",
      commercialMode: commercial.mode,
      // Keep this compatibility response aligned with the action policy enforced by checkout.
      // Live Paddle credentials alone cannot make a closed customer workflow purchasable.
      liveCheckout: availableActions.purchasePlan.enabled,
      // This legacy field means a self-service document workflow. Account creation can be
      // available separately through v2 without implying that files can be processed.
      selfService: availableActions.createAccount.enabled &&
        availableActions.compileCustomerDocuments.enabled,
      activationPolicy,
      auth,
      billing,
      r2,
      signedExport,
      coreV2,
      // WO-REL-2: whether TAVONEL_PAGE_METER_COHORT holds a valid value. Never which workspaces.
      pageMeter: pageMeterCohortConfigured() ? "page_meter_cohort_configured" : "page_meter_cohort_not_configured",
      // Freshness for machine consumers, from the same snapshot as the action policy above
      // (and the same field /api/status/v2 already publishes). It dates this configuration
      // snapshot; it does not claim a request recently succeeded.
      checkedAt: publicStatus.checkedAt,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
