/**
 * The document boundary this deployment enforces, in the order it is enforced.
 *
 * "02" used to say "Antivirus", which named a category and asserted nothing checkable. What the
 * CDR sanitizer now enforces is a ClamAV scan it cannot be started without: the malware-scan
 * opt-out was removed, so a service that comes up without a scanner refuses to serve, and a
 * document whose scan does not complete is refused rather than passed through. The adapter
 * measurement is `docs/evidence/receipts/malware_scan_latency_2026-09-06.json`, whose own status
 * is `IMPLEMENTED_NOT_LIVE` -- so this describes the control the sanitizer enforces, and no line
 * here claims a date on which a Cloud Run revision began serving it.
 */
export const BOUNDARY = [
  ["01", "Quarantine", "Browser-direct, tenant-scoped intake. Document bytes never pass through the application or the database."],
  ["02", "Sanitize", "ClamAV scan on the CDR sanitizer, fail-closed: it does not start without a scanner, and a document whose scan cannot clear is refused. Mandatory content disarm, with the sanitization proof kept as evidence."],
  ["03", "Understand", "Only sanitized artifacts reach analysis. A parser gets no tools and no broad credentials. A hosted reader receives the sanitized document over the network."],
  ["04", "Review", "A person decides before anything is promoted. Automated analysis produces a candidate, never a world."],
] as const;

/** Internal research notes on experiments and open questions. */
export const EVIDENCE = [
  {
    state: "unsupported",
    title: "Blind quality detection failed",
    takeaway: "What this means for you: nothing here ranks your documents by a quality score, because the score we tested did not beat sorting by length.",
    body: "We tested whether prediction-only signals could pick the worst documents without ground truth. They could not beat ranking by length alone. Published as unsupported, and not shipped as a feature.",
  },
  {
    state: "unproven",
    title: "Thresholds are set by judgement, not calibration",
    takeaway: "What this means for you: the cut-offs that decide when the system refuses or merges are set by judgement rather than by a measurement, so ask before you depend on one.",
    body: "Tests show the code does what its author intended. They do not show a threshold is right. No threshold here is presented as a measured result.",
  },
  /*
    BA-075. This card was titled with a frozen mechanism name -- one of the technologies on the
    disclosure registry's publication freeze -- and it reached a public page through the one
    directory `prohibited-phrases.test.ts` was not walking. The entry itself stays, because it
    is a real published limit on what the landing demonstration establishes. What changes is the
    title: the behaviour, not the name of the mechanism.
  */
  {
    state: "unproven",
    title: "Rebuilding only what changed",
    takeaway: "What this means for you: the landing-page demonstration runs on sample data, and it is not a capability TAVONEL gives you today.",
    body: "The landing demonstration follows a dependency path on declared sample data. It is not a shipped capability.",
  },
] as const;
