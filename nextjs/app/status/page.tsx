





import "@/app/tavonel-public.css";
import "@/app/tavonel-trust.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import type { Metadata } from "next";
import { routeViewport } from "@/lib/v34/route-metadata";
import Link from "next/link";
import type { Route } from "next";
import { PolicyDocument } from "@/components/policy-layout";
import { PublicSitePage } from "@/components/public-site-chrome";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";
import { CHANGELOG } from "@/lib/changelog";
import { readMcpCheck } from "@/lib/mcp-endpoint-check";
import { readPublicOperations } from "@/lib/operations";
import { readR2SignerEnv } from "@/lib/r2-synthetic-canary";
import { NOT_RUN, buildProbeSection } from "@/lib/status-probe";
import { SUPPORT_ACKNOWLEDGEMENT } from "@/lib/support-targets";
import { readProbeHistory } from "@/lib/synthetic-probe-store";
import styles from "./status.module.css";
export const dynamic = "force-dynamic";
export const viewport = routeViewport("/status");

export const metadata: Metadata = {
  // Each page declares its own address. Without this every route inherited the root
  // canonical ("/"), so a crawler was told 22 distinct pages were all the homepage.
  alternates: { canonical: "/status" },
  openGraph: { url: "/status", type: "website", siteName: "TAVONEL" },
  title: "Service status, probes and incident history — TAVONEL",
  description: "Component-by-component state of the active TAVONEL deployment, the last synthetic probe result, incident history and where to report an issue.",
};
/*
  A named month, because 08/09/2026 is two different dates.

  `toLocaleString("en-GB")` printed "08/09/2026, 11:34:40" -- day-first, which a US or Korean
  reader reads month-first, turning today's live check into a month-old one or the reverse.
  RESOLVED A-6 says /status may not show a misleading state, and a freshness stamp a reader can
  misdate by four weeks is exactly that. Naming the month removes the ambiguity in every locale
  without changing the value or the timezone.
*/
const CHECKED_AT = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Seoul",
  day: "2-digit", month: "long", year: "numeric",
  hour: "2-digit", minute: "2-digit", hour12: false,
});

/*
  G2-013. The date the incident record starts, derived rather than typed.

  An incident history that says "none" without saying "since when" is not a record, it is a
  reassurance: the same sentence is true of a service that launched this morning and of one that
  has run for three years. The earliest release this repository has recorded is the earliest date
  anything about this service was public, so it is the date the claim is bounded by, and it moves
  on its own when the changelog does.
*/
const RECORD_STARTS = CHANGELOG.reduce(
  (earliest, entry) => (entry.date < earliest ? entry.date : earliest),
  CHANGELOG[0]!.date,
);

const DAY = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", day: "numeric", month: "long", year: "numeric" });

/** A timestamp or the not-yet-reported badge. Never an empty cell: an absence has to read as one. */
function stamp(iso: string | null) {
  return iso ? `${CHECKED_AT.format(new Date(iso))} KST` : NOT_RUN;
}

/*
  §77: this page states its scope, because it cannot state uptime.

  Every row in the first list comes from `readPublicOperations`, which reads this deployment's own
  configuration and activation gates at render time. Not one of them sends a request through the
  component it describes. The source value `configured` is shown in a neutral color: it means
  configured and open, not reachable. Before this separation a reader
  saw green operational rows from the active deployment and could not tell they might remain
  unchanged through an outage.

  O02 adds the other half rather than replacing the sentence. The second list is the last
  synthetic probe: results of requests actually sent through the dependencies, on a schedule, with
  no customer data. The two lists are deliberately not merged and are not styled alike, because
  the one thing a reader must not do is take a configuration row for a proof of work. Read
  together they say: this is wired, and this is what happened last time something tried it.
*/
/*
  BA-135. The display name for each component, beside the key rather than derived from it.

  The page rendered `key.replaceAll("_", " ")`, and the keys in `lib/operations.ts` are
  camelCase with no underscores in them -- so the transform was a no-op and the heading on the
  public status page was the repository's own object key, capitalized by CSS into
  "DocumentPipeline". `lib/site-navigation.ts` already named "the repository folder structure
  showing through as UI" as a thing to stop doing.

  A key with no label here renders the key, which is visible and wrong rather than blank and
  wrong; `operations.test.ts` holds that every component has a state, and this map is checked
  against the same object below.
*/
/*
  BA-134(d). Until a check reports, the six rows were six identical grey cards each saying nothing
  had happened -- the largest thing on the page, and all of it an absence. One line replaces them,
  naming what will report, and the page opens on configuration rows whose color does not imply
  a successful request.
*/
const DEPENDENCIES_SENTENCE = "the document sanitizer, the legacy OCR reader, the compiler core, object storage, the database and billing.";

const COMPONENT_LABEL: Record<string, string> = {
  website: "Website",
  authentication: "Authentication",
  documentPipeline: "Document pipeline",
  customerIntake: "Customer file intake",
  billing: "Billing",
  export: "Export",
};

export default async function StatusPage() {
  const status = readPublicOperations();
  const signer = readR2SignerEnv();
  const mcpCheck = readMcpCheck();
  const probe = buildProbeSection(
    signer ? await readProbeHistory(signer) : { ok: false as const, code: "PROBE_STORE_NOT_CONFIGURED" },
  );
  const mcp = await mcpCheck;
    /*
    BQ-136. The action this page closes on is the one it spends three paragraphs asking for.

    PolicyDocument ends every document with "Back to the Trust Center", which is right for a
    policy a reader arrived at from a contract. It is wrong here: somebody on the status page
    is on it because something looks broken, and this page tells them twice to report what
    they are seeing rather than wait for it to appear -- then offered them a link to a
    marketing index. The reporting route is the closing action.
  */
  return <PublicSitePage template="T5" path="/status"><BreadcrumbJsonLd trail={[{ name: "Service status", path: "/status" }]} /><PolicyDocument closing={<Link className="btn" href={"/contact" as Route}>Report an outage</Link>} title="TAVONEL service status" intro={<>The first group below is TAVONEL&rsquo;s live configuration and activation state, read {CHECKED_AT.format(new Date(status.generatedAt))} KST when this page rendered. &ldquo;Configured&rdquo; means the component is configured and its gate is open. It does not mean a request recently succeeded. Scheduled checks report request outcomes separately further down. Report an outage you are seeing rather than waiting for it to appear here.</>}>
    {/*
      The six sections in source order, laid out by status.module.css: the three status grids keep
      the full width, the incident record and the subscription path share a row on desktop, and a
      phone gets one stack in this order. Plain `div`s, so the headings, the "On this page" index
      read from them, and the accessibility tree are what they were.
    */}
    <div className={styles.sections}>
    <div className={`${styles.section} ${styles.wide}`}>
    <h2>Configuration and activation state</h2>
    <div className="status-list">{Object.entries(status.components).map(([key, value]) => <article key={key} data-state={value.state}><span>{value.state.replaceAll("_", " ")}</span><h3>{COMPONENT_LABEL[key] ?? key}</h3><p>{value.detail}</p></article>)}</div>
    </div>

    <div className={`${styles.section} ${styles.wide}`}>
    <h2>Scheduled dependency checks</h2>
    <div className={styles.guidance}>
    <p>Request checks here run on a schedule without customer data and report what came back. Billing is a configuration-only check. It sends no request through a payment flow. A row marked &ldquo;not probed&rdquo; is neither a pass nor a failure: nothing was sent, and the reason is given.</p>
    <p>
      Last check that passed: <strong>{stamp(probe.lastSuccessfulAt)}</strong>. Most recent check
      of any outcome: <strong>{stamp(probe.lastRunAt)}</strong>
      {probe.lastRunOk === null ? null : probe.lastRunOk ? " (passed)" : " (did not pass)"}.{" "}
      {probe.window.sentence}
    </p>
    <p>Production OCR runs on Mistral&rsquo;s OCR API. No scheduled check sends it a request, so this page does not report whether it is answering. The legacy OCR reader row is the earlier RunPod GPU reader, which is not the production route. A Jev skip gate, which would read clean text pages from the PDF&rsquo;s own text layer instead of sending them to OCR, is built and off by default.</p>
    </div>
    {/*
      The word in the badge is the state; `data-state` only picks a colour, and it is picked from
      the vocabulary `tavonel.css` already styles. `failed` now has its own rule there, so it is
      passed through rather than borrowing `closed` -- a request that came back wrong and a
      capability deliberately switched off are different facts and no longer look identical. An
      absence still borrows `not_configured` (muted), because an unstyled value would inherit
      the green of `operational`, and a failed probe rendered green is worse than no probe.
    */}
    {probe.rows.every((row) => row.state === NOT_RUN)
      ? <p>Scheduled dependency checks begin reporting here with the next run: {DEPENDENCIES_SENTENCE}</p>
      : <div className="status-list">{probe.rows.map((row) => <article key={row.name} data-state={row.state === "operational" ? "operational" : row.state === "failed" ? "failed" : row.state === "configured" ? "configured" : "not_configured"}><span>{row.state}</span><h3>{row.label}</h3><p>{row.detail}</p></article>)}</div>}
    <p>Full pipeline check: {probe.fixtureE2E}</p>
    {/*
      The same not-covered pattern, for a silence a reader could fill in wrongly: a database row
      that says operational is not a statement about backups or restores. The line does not claim
      the thing is broken or working; it says this page does not report it.
    */}
    <p>Database backup and restore: Not covered. Nothing on this page reports whether backups are being taken or a restore has been tested, and a database check passing does not answer either question.</p>
    </div>

    <div className={`${styles.section} ${styles.wide}`}>
    <h2>MCP endpoint checks</h2>
    <div className={styles.guidance}>
    <p>
      One anonymous MCP <code>initialize</code> request to each public endpoint, sent when this page renders
      and reused for up to a minute. It carries no token and calls no tool, so it does not report whether
      sign-in or any tool works.
    </p>
    {mcp.checkedAt ? <p>Checked: <strong>{stamp(mcp.checkedAt)}</strong>.</p> : null}
    </div>
    <div className="status-list">{mcp.rows.map((row) => <article key={row.path} data-state={row.state === "answered" ? "operational" : row.state === "sign-in required" ? "configured" : row.state === "failed" ? "failed" : "not_configured"}><span>{row.state}</span><h3>{row.label}</h3><p><code>{row.path}</code>: {row.detail}</p></article>)}</div>
    </div>

    {/*
      G2-013. What a buyer expects from a status page and did not get: an incident record, and a
      way to be told without coming back to look.

      What is deliberately absent is an uptime percentage. The probe history holds twenty stored
      runs of a check that does not carry a document through the pipeline, and a 30- or 90-day
      figure computed from that would be a number about the prober rather than about the service.
      The run window is already stated above in the terms it can actually support.

      The subscribe path is the feed that already exists and already resolves, plus the address a
      person reads. Neither is a new promise: an announcement list nobody has built would be.
    */}
    <div className={styles.section}>
    <h2>Incident history</h2>
    <p>
      No incident has been recorded since {DAY.format(new Date(`${RECORD_STARTS}T00:00:00+09:00`))},
      the first release recorded in the changelog. When one occurs it is published here with what
      happened, what it affected and what changed afterwards, and it stays published. What is
      published is a customer-facing record: never a log location, a request id, a digest or
      another customer&rsquo;s name.
    </p>
    <p>
      If this page is unavailable, report service impact to support@tavonel.com.
    </p>
    </div>

    <div className={styles.section}>
    <h2>Getting told without coming back</h2>
    <p>
      Releases and the changes that come with them are published on the{" "}
      <Link href={"/changelog" as Route}>changelog</Link>, which has an{" "}
      <a href="/changelog/feed.xml">Atom feed</a> any reader can subscribe to. For an incident
      affecting your workspace, email support@tavonel.com for direct updates.
    </p>
    </div>

    <div className={`${styles.section} ${styles.wide}`}>
    <h2>Incident contact</h2>
    <div className={styles.guidance}>
    <p>Report service impact to support@tavonel.com and security issues to security@tavonel.com. Do not include document contents in email.</p>
    {/* The support target, imported rather than written: /contact prints the same constant. */}
    <p>{SUPPORT_ACKNOWLEDGEMENT}</p>
    </div>
    </div>
    </div>
  </PolicyDocument></PublicSitePage>;
}
