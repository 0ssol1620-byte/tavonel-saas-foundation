/*
  WO-LI-1 switches. Both default OFF and turn on only for the exact string "true" (the repository's
  flag convention, e.g. TAVONEL_REMOTE_MCP_CANONICAL_TOOLS); unset, empty, "1", "TRUE" and " true" are off.

  ADVISORY_QUOTE_OK (TAVONEL_LARGE_INTAKE_ADVISORY_QUOTE_OK) is a second switch, read only at approval: without it a
        plan whose PDFs are priced from the server's own probe (`server_probe_advisory`) cannot be approved.
  PLAN  gates the three /api/intake routes (plan, runs, run status). OFF: each answers 404, the same
        shape as the other gated routes, and nothing else in the product changes.
  SPLIT is the splitter. No splitter exists in this work order (WO-LI-2), so this switch is read by
        `splitterAvailable` and nothing else; turning it on today still reports "unavailable".
*/
type Env = Record<string, string | undefined>;

export const LARGE_INTAKE_PLAN_FLAG = "TAVONEL_LARGE_INTAKE_PLAN_ENABLED";
export const LARGE_INTAKE_SPLIT_FLAG = "TAVONEL_LARGE_INTAKE_SPLIT";
export const LARGE_INTAKE_ADVISORY_QUOTE_FLAG = "TAVONEL_LARGE_INTAKE_ADVISORY_QUOTE_OK";

export const largeIntakePlanEnabled = (env: Env = process.env): boolean => env[LARGE_INTAKE_PLAN_FLAG] === "true";

/**
 * The PLAN flag alone never lets a run be APPROVED on the page count this server's own parser made (review LI-1 r5:
 * a custom parser cannot be shown equivalent to qpdf / pdfium, and a wrong count is an underpaying customer). That
 * count is `server_probe_advisory`; approving a plan that prices a PDF from one needs this second, explicit switch
 * (default OFF, exact string "true"). A count made by the processing worker (`worker_counted`, bound to the file's
 * sha256 and size) is not affected.
 */
export const largeIntakeAdvisoryQuoteOk = (env: Env = process.env): boolean => env[LARGE_INTAKE_ADVISORY_QUOTE_FLAG] === "true";

/**
 * Whether a splitter can accept work. A flag alone is not a splitter: until WO-LI-2 ships one, this
 * is false whatever the environment says, so a run that needs splitting is refused honestly rather
 * than parked forever. WO-LI-2 replaces the second operand with the splitter's own health.
 */
export const SPLITTER_IMPLEMENTED = false as boolean;
export const splitterAvailable = (env: Env = process.env): boolean =>
  SPLITTER_IMPLEMENTED && env[LARGE_INTAKE_SPLIT_FLAG] === "true";
