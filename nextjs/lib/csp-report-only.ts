/*
  §41 Phase 1–2: the strict CSP, measured before it is enforced.

  The enforced policy in `next.config.mjs` carries `'unsafe-inline'` on script-src, which is the
  one directive that decides whether CSP contains an XSS at all. It cannot simply be dropped:
  nobody knows yet which inline scripts this deployment actually emits, and a strict policy that
  breaks Paddle checkout costs more than the injection it prevents.

  So this is the measurement, not the fix. Every response carries a second, strict policy in
  `Report-Only`, and the browser reports what that policy *would* have blocked to
  `/api/csp-report` without refusing anything. Phase 3 reads those reports; Phase 4 promotes the
  policy to enforced. Nothing here changes what is enforced today, and `security-headers.test.ts`
  holds the enforced header byte-for-byte so that stays true.

  Two deliberate narrowings:

  - script-src only. `style-src 'unsafe-inline'` matches the enforced policy so this header keeps
    reporting on one directive.

    The reason first recorded here was wrong, and it is worth correcting in place rather than
    deleting, because it is what deferred a free hardening for a whole phase. It said next/font
    and Next's own style injection emit an inline <style> on every page, so a strict style-src
    would bury the script findings under thousands of style reports. A production build says
    otherwise: across 27 prerendered pages there are **zero** <style> elements and 13 style
    attributes, and next/font emits a `<link rel="stylesheet">`. The enforced policy in
    `next.config.mjs` now carries `style-src-elem 'self'` on the strength of that measurement, so
    styles are stricter where it counts and this header stays script-shaped on purpose.
  - The nonce is not yet handed to first-party scripts. Reading `headers()` in the root layout to
    stamp a nonce onto the JSON-LD block would opt every page out of static rendering, and Phase 1
    is supposed to find out what is inline, not pay for the fix before the answer is in. The
    report for this lane lists the inline sources by hand; the nonce here is what makes the
    report-only policy strict enough for those reports to be produced at all.

  T1-004 amends the first sentence of this comment: the header is no longer on "every response".

  `middleware.ts` now sends it only where `cspNonceEnforcedPath` is true, because a nonce policy
  on a prerendered document is a policy that page cannot pass -- its HTML was written at build
  time and carries no nonce, so all ~26 of the framework's inline scripts violate it on every
  view. Chrome logged that as a "serious" issue on every public page the 2026-09-15 audit opened,
  and the reports it produced said nothing except which pages are prerendered. The measurement is
  unchanged in kind; it is now taken where a promotion could actually follow from it.
*/

export const CSP_REPORT_PATH = "/api/csp-report";

/** One fresh nonce per response. 128 bits, which is the CSP spec's own floor. */
export function generateCspNonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}

/**
 * The strict policy, in Report-Only. Same allowlists as the enforced policy — Paddle, Supabase,
 * R2 — with `'unsafe-inline'` on script-src replaced by a nonce plus `'strict-dynamic'`.
 *
 * `'strict-dynamic'` makes a browser that understands it ignore the host allowlist on script-src
 * entirely and trust only what a nonced script loads. The Paddle hosts stay for browsers that do
 * not, where they are the whole policy.
 */
export function cspReportOnly(nonce: string) {
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    `script-src 'nonce-${nonce}' 'strict-dynamic' https://cdn.paddle.com https://*.paddle.com https://www.googletagmanager.com https://www.clarity.ms https://scripts.clarity.ms`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://c.clarity.ms",
    "font-src 'self' data:",
    "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://*.paddle.com https://*.r2.cloudflarestorage.com https://www.google-analytics.com https://region1.google-analytics.com https://*.clarity.ms",
    "frame-src 'self' https://*.paddle.com https://*.r2.cloudflarestorage.com",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    // Both, on purpose: `report-uri` is what Safari and older Chrome still send to, `report-to`
    // is what current Chrome sends to, and Phase 3 needs reports from every browser a buyer uses.
    `report-uri ${CSP_REPORT_PATH}`,
    "report-to csp-endpoint",
  ].join("; ");
}

/** Value of the `Reporting-Endpoints` header that names the group `report-to` refers to. */
export const CSP_REPORTING_ENDPOINTS = `csp-endpoint="${CSP_REPORT_PATH}"`;

export type CspViolation = {
  documentPath: string;
  directive: string;
  blockedSource: string;
  disposition: string;
};

/*
  A violation report is a document the browser composed about a page the reporter was looking at,
  so it is treated as hostile data and as personal data at once. Three fields are dropped rather
  than logged:

  - `script-sample`, because on an authenticated workspace page the 40 bytes it carries can be
    the customer's own document text.
  - the query string and fragment of `document-uri` and `referrer`, because a share link or an
    auth callback puts a token there. Only the path survives.
  - `blocked-uri` beyond its origin, for the same reason.

  What is left is the four fields Phase 3 actually reads: which page, which directive, which
  origin, and whether it was reported or enforced.
*/
function safeOrigin(value: unknown) {
  if (typeof value !== "string" || !value) return "unknown";
  // The CSP keywords a browser reports instead of a URL. They are the interesting ones.
  if (["inline", "eval", "wasm-eval", "self", "data", "blob", "about"].includes(value)) return value;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "unparseable";
  }
}

function safePath(value: unknown) {
  if (typeof value !== "string" || !value) return "unknown";
  try {
    return new URL(value).pathname;
  } catch {
    return "unparseable";
  }
}

/**
 * Reduce one report body — either the `application/csp-report` shape or the newer
 * `application/reports+json` one — to the four fields that may be logged. Returns null for
 * anything that is not a CSP violation report, so a stray POST is rejected rather than logged.
 */
export function summarizeCspReport(body: unknown): CspViolation | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const legacy = record["csp-report"];
  const report = (legacy && typeof legacy === "object" ? legacy : record) as Record<string, unknown>;
  const directive = report["effective-directive"] ?? report["violated-directive"] ?? report.effectiveDirective;
  if (typeof directive !== "string" || !directive) return null;
  return {
    documentPath: safePath(report["document-uri"] ?? report.documentURL),
    // A directive value is a token list; only the directive name is needed and the rest is policy
    // text the log does not need repeated on every row.
    directive: directive.split(/\s+/)[0]!,
    blockedSource: safeOrigin(report["blocked-uri"] ?? report.blockedURL),
    disposition: report.disposition === "enforce" ? "enforce" : "report",
  };
}
