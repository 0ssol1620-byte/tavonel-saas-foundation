import { activationPolicy } from "@/lib/activation-policy";
import { catalogConfigured, readPaddleBrowserConfig } from "@/lib/billing-catalog";
import { readCommercialState } from "@/lib/commercial-state";
import { readBillingSecret } from "@/lib/billing-secrets";
import { readExportSignerEnv } from "@/lib/export-signing";
import { readPaddleApiConfig } from "@/lib/paddle-api";
import { readProductCoreV2Env } from "@/lib/core-runtime-v2";
import { readPublicStatusV2 } from "@/lib/public-status";
import { FOUNDATION_R2_BUCKET, readR2SignerEnv } from "@/lib/r2-synthetic-canary";
import { readSupabaseAdminConfig } from "@/lib/supabase-admin";

export const LEGAL_EFFECTIVE_DATE = "2026-08-30";

/*
  BA-167. When each legal document was last changed, which is not when it took effect.

  Four documents printed `LEGAL_EFFECTIVE_DATE` and nothing else, so a reader comparing /privacy
  against the DPA found a notice dated 2026-08-30 describing work recorded on 2026-09-10 beside a
  contract dated 2026-09-11, with no way to tell which was current. The effective date is the day
  the terms began to apply and does not move when wording changes; this is the day the wording
  last changed, and it is the date of the commit that changed it.

  2026-10-19 (P2-34, D-21): /privacy and /subprocessors gained the Vercel Web Analytics notice
  (ANALYTICS-ACTIVATION-2026-10-17 §4.5 items 1-3, 5). Item 6 names the founder's approval day,
  2026-10-17, as the date; this keeps the rule above instead, because a "last updated" date earlier
  than the words it dates would be printed on a page that did not yet say them. Founder veto open.

  2026-11-09 (GX-03, founder): /privacy and /subprocessors say that cookieless Vercel page views run
  unless a visitor declines, rather than only after a yes.

  2026-11-27 (WO-LF-0, orchestrator under the founder's 2026-11-09 delegation): /privacy narrows
  suspension on removal to the connected cloud accounts and says that a file deleted from a
  local-folder agent's folder is not removed or suspended on its own.

  2026-12-10: /privacy names the reader the Foundation worker actually sends the sanitized page
  images to. Since 2026-12-09 the deployed worker reads through Mistral OCR 4
  (`TAVONEL_OCR_PROVIDER=mistral`, worker version `6f14502d`), and /subprocessors had said so
  rather than /privacy, which still attributed the reading to the RunPod endpoint alone. The
  OpenAI-compatible RunPod reader was not removed: it stays configured as the rollback reader.
  The notice now carries the retention Mistral's API applies by default and what its terms
  allow the account to opt out of, in the same words /subprocessors publishes.

  2026-12-21: Zero Data Retention is active on the Mistral account, and the worker sends the
  sanitized PDF inline to `/v1/ocr` (Base64, no `/v1/files` upload or delete; PR #555), so /privacy and
  /subprocessors drop the "delete call carries no ZDR assurance" sentence and say so. The line about
  what Mistral's terms allow the account to opt out of stays until the provider confirms in writing
  that ZDR also excludes training use.

  2026-12-22: /privacy gains "MCP and external AI host connectors": a connection creates a revocable
  `tvnl_mcp_` key listed under Workspace > Developers, tool results go to the AI host the user chose, and
  that host's own terms govern what it does with them.

  2026-12-23: /privacy's International processing section names the OpenGateway shadow evaluation leg:
  for allow-listed evaluation workspaces only, the RunPod reader sends page images of the sanitized PDF
  to OpenGateway's API (model `sionic-ai/jev-omni`) for page-type classification, and /subprocessors lists
  OpenGateway as a processor (PR #593, founder approved 2026-12-23).

  2026-12-23: the /privacy title and the short training-data sentences on other pages name TAVONEL as the
  one that does not train. ZDR is a retention commitment and is not cited as a training record.

  2026-12-24: the Mistral admin console showed the API training setting and Labs models off on
  2026-12-18 (saved screenshot). The pages state that dated setting beside what the terms allow. It is not
  a contract term, and nothing is claimed for calls before 2026-12-18.

  2026-12-24: /privacy, /trust, /security and /docs/mcp carry one scope summary
  (`RETENTION_SCOPE_CLAIM`, lib/security-claims.ts). No data flow changed.

  2026-12-25: `TRAINING_DATA_CLAIM` (landing, /security, /company, /contact) takes the same ZDR scoping
  and sends the reader to /subprocessors for the provider's terms. The terms sentence on /privacy and
  /subprocessors is unchanged. No data flow changed.

  2026-12-26: the shared training sentences (also on /privacy) say they cover TAVONEL's own use, and
  /subprocessors tables the OCR routes and each model provider's training terms. No data flow changed.

  2027-01-01: /privacy's MCP section lists what is received from the AI host, why and for how long, and
  names Cloudflare Workers AI, not RunPod, for the search models (the move was 2026-12-12).

  2027-01-02: /privacy and /subprocessors separate the rasterized PDF route from the MD, TXT, CSV and
  JSON text route, and say what happens to an optional source display name (#830).

  2027-01-03: /privacy and /subprocessors describe DeepInfra as a planned, inactive reranking
  provider. No data flow changed.
*/
export const LEGAL_LAST_UPDATED = "2027-01-03";

/*
  SD-07. One draft label, on every legal document, until counsel signs it off.

  /terms gained governing law, a liability cap, a warranty disclaimer, an indemnity and a
  change-notice clause on 2026-09-16; /privacy gained the framework names, a legal basis per
  purpose and a cookie table; /refunds collapsed two conflicting rules into one. None of it has
  been read by a lawyer, and a document governing live paid subscriptions that says nothing about
  its own review status invites a reader to assume it has had one.

  The wording is the customer's, per the "Public wording of delegated values" section of
  `docs/policy/DECISION_LOG_2026-09-11.md`: a document under review says that it is under review,
  and the process vocabulary stays in the log. It is one constant so the four documents cannot
  end up carrying three different disclaimers, and so that removing it after a legal review is
  one edit in one place.

  2026-09-30. /terms no longer carries this label: it renders the versioned, hashed self-service
  terms an owner accepts, and those change by new version, not in place. The label stays on the
  notices and policy pages that are still maintained in place (/privacy, /refunds,
  /subprocessors), and it now says which document is the agreement so a reader of one of those
  pages is not left with "Draft v1" beside a 2026-09-30 contract.
*/
export const LEGAL_DRAFT_NOTICE =
  "The last-updated date identifies this notice. Your workspace agreement is the versioned self-service terms and processing addendum linked from the Terms page.";

export function readPublicOperations() {
  const commercial = readCommercialState();
  const sandbox = commercial.provider === "sandbox";
  /*
    S6-17 item 7 (G1-COPY, SERVICE-DEFINITION D17). This read `commercial.liveChargesEnabled` alone,
    so with the launch flag on /status printed "configured — Paddle live checkout" and /api/readyz
    "billingLive": true while /api/status said "liveCheckout": false, because purchasePlan also
    needs self-service access and an open customer-data path. Billing is "live" here exactly when
    a plan can be bought, which is the one predicate /api/status, checkout and this row now share.
  */
  const billingLaunchApproved = readPublicStatusV2().availableActions.purchasePlan.enabled;
  const auth = Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim().startsWith("https://") &&
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim(),
  );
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
  const signer = readR2SignerEnv();

  return {
    generatedAt: new Date().toISOString(),
    service: "TAVONEL Foundation",
    // Posture is a commercial decision, not a Paddle environment. Reading the provider here
    // made a production-keyed pilot deployment describe itself as "live".
    phase: commercial.mode === "live" ? "live" : "private_pilot",
    components: {
      website: { state: "configured", detail: "Public site and authenticated workspace" },
      authentication: {
        state: auth ? "configured" : "not_configured",
        detail: "Google OAuth through the dedicated Supabase project",
      },
      /*
        "restricted" said nothing and covered two different situations. RESOLVED A-6.

        A reader of /status was given the same word for a processing gate that policy holds shut
        and for a billing integration that is fully configured and deliberately not charging
        anyone yet. Neither is a degraded service, and "restricted" reads like one.

        They are now named by what this function actually knows about each. The pipeline row is
        `closed`: customer document admission is held shut by `customerData` even when the
        processing components are configured. The billing row is `disabled`: every check passes and the
        live-charge switch is off. No branch may produce an empty state -- `operations.test.ts`
        holds that -- so no row on /status renders without a word.
      */
      documentPipeline: {
        state:
          activationPolicy.customerIntake.enabled &&
          activationPolicy.customerData.enabled &&
          activationPolicy.cdr.enabled &&
          activationPolicy.ocrGpu.enabled
            ? "configured"
            : "closed",
        detail: "Quarantine, content disarm and OCR candidate processing. Production OCR uses Mistral's OCR API.",
      },
      /*
        Intake gets its own row because the pipeline row above folds four switches into one
        word, so a reader could not tell whether uploading their own files is open -- the one
        question /api tells machine consumers this surface answers. The state and the detail
        are the activation policy itself, the same source /api/status publishes, so the human
        page and the machine surface cannot drift into different answers. The detail is the
        policy reason verbatim: intake opens per workspace, and a shorter paraphrase here
        would read as open for everyone.
      */
      customerIntake: {
        state: activationPolicy.customerIntake.enabled ? "configured" : "closed",
        detail: activationPolicy.customerIntake.reason,
      },
      billing: {
        state: Object.values(billingChecks).every(Boolean)
          ? sandbox
            ? "test_only"
            : billingLaunchApproved
              ? "configured"
              : "disabled"
          : "not_configured",
        detail: sandbox
          ? "Paddle sandbox, no real charge"
          : billingLaunchApproved
            ? "Paddle live checkout"
            // G1-COPY: with the launch flag on and the purchase path closed, "launch approval pending" was false.
            : commercial.liveChargesEnabled
              ? "Paddle live checkout configured, but checkout is closed and no plan can be bought"
              : "Paddle live checkout configured, but launch approval is pending",
      },
      export: {
        state: readExportSignerEnv() ? "configured" : "not_configured",
        detail: "Signed portable knowledge packages",
      },
    },
    readiness: {
      auth,
      storage: Boolean(signer && signer.bucket === FOUNDATION_R2_BUCKET),
      signedExport: Boolean(readExportSignerEnv()),
      compiler: Boolean(readProductCoreV2Env()),
      billingConfigured: Object.values(billingChecks).every(Boolean),
      billingLive: billingLaunchApproved && Object.values(billingChecks).every(Boolean),
      promotionRequiresHumanApproval: !activationPolicy.candidatePromotion.enabled,
    },
  } as const;
}

export function isServiceReady() {
  const { readiness } = readPublicOperations();
  return (
    readiness.auth &&
    readiness.storage &&
    readiness.signedExport &&
    readiness.compiler &&
    readiness.promotionRequiresHumanApproval
  );
}
