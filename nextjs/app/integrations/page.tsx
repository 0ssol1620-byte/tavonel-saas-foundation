





import "@/app/tavonel-public.css";
import "@/app/tavonel-connect.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import type { Metadata } from "next";
import Link from "next/link";
import { PublicPageShell } from "@/components/public-page-shell";
import PublicPrimaryCta from "@/components/public-primary-cta";
import { activationPolicy } from "@/lib/activation-policy";
import { OAUTH_CONNECTOR_PROVIDERS, OAUTH_CONNECTOR_SCOPES } from "@/lib/connector-oauth";
import { PageToc, tocEntries } from "@/components/docs/page-toc";

export const metadata: Metadata = {
  title: "Integrations: connect read-only source systems — TAVONEL",
  description: "Connect a source system read-only and start each import yourself. TAVONEL records the revision of every imported file, so the compiled World stays traceable.",
  alternates: { canonical: "/integrations" },
  openGraph: { url: "/integrations", type: "website", siteName: "TAVONEL" },
};

/*
  The public surface names the access mode and next action. Provider qualification belongs to
  the connection record created after a real account is verified, where its scope is actionable.
  The private routes are explicitly customer-run because the source agent holds those credentials
  inside the customer's network.
*/
const OAUTH = [
  {
    name: "Google Drive",
    provider: "google_drive",
    access: "Read-only",
    description: "Discover and import Drive files read-only, tracking the file checksum as its revision.",
    /*
      BA-065. Every connector's deletion answer used to end on our internal qualification state
      -- "real-account lifecycle qualification is still required" -- in the one place a security
      reviewer reads most carefully, three times over. What each row says now is what the
      adapter does at that event, which is what the reviewer came for. The qualification state
      is a fact about our test coverage, and it is stated once, on /trust.

      The lifecycle reader binds a pre-snapshot watermark and consumes Drive changes after the
      snapshot, which is why this row can name content versions as well as removals.
    */
    deletion: "The versioned changes reader observes renames, content versions and removal or lost-access events. A removal or a lost-access event suspends the bound source and stops the sync for review before its checkpoint advances — nothing compiles from a source we can no longer read.",
    cursor: "Versioned snapshot and changes tokens, bound to the selected drive and stored per connection.",
  },
  {
    name: "Dropbox",
    provider: "dropbox",
    access: "Read-only",
    description: "Import folders recursively with revision tracking and explicit deleted entries.",
    deletion: "A deleted entry or a lost-access event suspends the bound source and stops the sync for review before its checkpoint advances — nothing compiles from a source we can no longer read.",
    cursor: "The provider cursor; malformed continuation is refused.",
  },
  {
    name: "OneDrive / SharePoint",
    provider: "microsoft_graph",
    access: "Read-only",
    description: "Read Microsoft Graph drives and sites through delta sync with eTag revisions.",
    deletion: "A deleted facet or a lost-access event suspends the bound source and stops the sync for review before its checkpoint advances — nothing compiles from a source we can no longer read. Off-origin continuation links are refused.",
    cursor: "@odata.nextLink / @odata.deltaLink, origin-validated.",
  },
] as const;

const INFRA = [
  ["Local folder", "Customer-run", "Read a folder on a local NTFS or ReFS drive (Windows) or a supported local Linux file system through your own import agent."],
  ["S3-compatible object storage", "Customer-run", "Import a selected bucket and prefix while credentials stay with your agent."],
] as const;

/*
  I04. The rows above say "Customer-run" and stopped there, which is the honest label and not
  yet an answer: the reader who accepts it immediately needs install, permissions, restart,
  outage and update behaviour, and none of it was written anywhere on the site or in
  docs/runbooks.

  Each answer below is read off `public/developer/tavonel-source-agent.py` and
  `public/developer/channel.json` rather than described from intent. Two of them are the ones
  a reader will be surprised by, so they are stated plainly instead of softened: one run is
  one sync and exits unless --watch keeps it resident, so the customer's scheduler or supervisor is
  the whole schedule; and the agent's own retry is bounded by --retry-limit, past which the
  customer's scheduler is the whole retry (S6-16, G1-COPY). The long form, with
  the error-message table, is served at /developer/source-agent-operations.md (copied verbatim
  from docs/runbooks/ at integration) and linked from the panel below.
*/
const AGENT_OPERATIONS: Array<[string, string]> = [
  ["Install", "Python 3.12 or newer. Verify the download against the sha256 in the distribution record at /developer/channel.json, create the connection in Workspace to get its id, and put the API key in the TAVONEL_API_KEY environment variable \u2014 the agent reads it from nowhere else. S3-compatible mode additionally needs boto3, which you install; the agent stops and says so if it is missing."],
  ["Permissions", "Read on the directory tree, or ListObjectsV2 and GetObject on the bucket and prefix. Nothing more: the agent never writes to your source. Storage credentials are resolved on your host and are never sent to us. It skips symbolic links and refuses a path that resolves outside the root you gave it. Outbound HTTPS only, no inbound port."],
  /*
    S6-16 (DECISION-REGISTER-2026-10-17, G1-COPY). This row said the agent "is not a service and
    has no internal timer". The agent has a resident mode: --watch, --poll-seconds and --max-cycles
    in parser() and the loop in run() of tavonel-source-agent.py. The row names it, and because
    nothing on our side notices a watch that has stopped (no G7 heartbeat exists), it promises no
    unattended operation.
  */
  ["Runs", "By default one invocation performs one sync and exits; cron, a systemd timer or Task Scheduler is what makes it periodic, and that interval is your import latency. With --watch it stays resident and repeats the sync every --poll-seconds until it is stopped. Nothing on our side notices a watch that has stopped, so it is not an unattended service: run it under a supervisor that restarts it and reports when it exits. Do not run two against one connection at once."],
  ["Restart and network outage", "The local cursor file is written only after we have committed the batch, so a killed process, a reboot or a dropped connection leaves it untouched and the next run sends the same work again; per-file upload keys are derived from the connection, path and revision, so a repeat resolves to the same document rather than a duplicate. A transient network or HTTP error is retried within the run up to --retry-limit times; a failure past that exits non-zero and waits for your scheduler."],
  ["Update", "The distribution record at /developer/channel.json carries the current version, the minimum Python and the sha256 of the agent. Compare, download, verify the hash, replace the file, keep the cursor state. There is no self-update and no notification, so checking that record is a task you schedule."],
  ["Responsibility", "The host, its uptime, the scheduler, the credentials and noticing a failed run are yours, because the agent runs inside your network on your machine. We do not monitor it: an agent that stopped looks to us like a source with no changes. We are responsible for the API it calls, the upload capability, the cursor commit and everything after the upload."],
  /*
    BA-061. The last thing a reader saw before "Connect a source" was five lines of 11px mono
    saying no customer install of this agent has ever been qualified end to end and that it
    cannot be monitored.

    The monitoring fact is a real buying input and stays, here, where a reader has chosen the
    detail -- written as where a failure surfaces rather than as what we cannot see. What went
    is our internal qualification state: it is a fact about our test coverage, and the sentence
    beside it already tells the reader that timings come from a run on their own corpus.
  */
  ["Monitoring", "The agent runs on your host under your scheduler, so your scheduler is where a failed run surfaces: the process exits non-zero and reports there. It has no inbound port, no health endpoint and no callback to us, so its liveness is whatever your scheduler reports. Timings are whatever a run on your own files produces."],
] as const;

/*
  G2-015. The support table, generated rather than written, and a named list of what is absent.

  The page described five connectors in the present tense and said nothing about the six systems a
  reader arrives asking for. A missing row reads as an oversight; a named absence reads as an
  answer, and the reader who needs Confluence today can stop reading on this screen.

  The supported half is `OAUTH_CONNECTOR_PROVIDERS` -- the same list the OAuth routes and the
  connection store validate against -- joined to the rows above, so a provider added to the product
  cannot ship without a row here and a row here cannot describe a provider the product does not
  have: the throw below is that check. The unsupported half is a list of names with no capability
  claim attached; nothing here says when, because nothing here knows.
*/
const OAUTH_BY_PROVIDER = new Map(OAUTH.map((connector) => [connector.provider, connector] as const));
const SUPPORTED_ROWS = OAUTH_CONNECTOR_PROVIDERS.map((provider) => {
  const connector = OAUTH_BY_PROVIDER.get(provider);
  if (!connector) throw new Error(`/integrations has no row for the OAuth provider "${provider}"`);
  return [connector.name, "Managed OAuth connection", "Read-only, with revisions tracked"] as const;
});
const SUPPORT_ROWS: ReadonlyArray<readonly [string, string, string]> = [
  ...SUPPORTED_ROWS,
  ...INFRA.map(([name, , description]) => [name, "Customer-run agent", description.split(".")[0]!] as const),
];

/*
  Named because a reader looks for them, not because any of them is planned. None is on a roadmap
  this site publishes, and adding one here without a connector behind it would be the promise the
  rest of the page is careful not to make. Written as what has no connector rather than as a list
  of absences: `public-copy-purge.test.ts` bars the defensive register on a sales surface, and a
  reader who came for Confluence needs the answer, not an apology for it.
*/
const NO_CONNECTOR = ["Confluence", "Notion", "Slack", "GitHub", "Box", "Jira"] as const;

/*
  BQ-100. The connector sections, as the title column's navigation.

  The decision puts navigation beside the heading on a reference route and collapses every other
  route to one reading measure; the collapse in `app/product-polish.css` is the condition itself,
  so naming the three sections is the whole of the fix. The section headings below already sit in
  their own title columns -- only the H1 column was empty.
*/
const SECTIONS = ["What connects", "Cloud document systems", "File and object storage"] as const;

export default function IntegrationsPage() {
  const sections = tocEntries(SECTIONS);

  return (
    <PublicPageShell template="T1">
      <section className="scene doc"><div className="shell">
        <div className="body">
          <div className="stack">
            <h1 className="document-title">Compile where your knowledge already lives.</h1>
            <PageToc entries={sections} />
          </div>
          <div className="stack">
            {/*
              S6-17 item 2 (G1-COPY). "Connect a source once. TAVONEL discovers and imports
              read-only, then tracks revisions" described a resync that does not run: an import is
              started by hand, there is no resync cron or provider webhook, and an import does not
              start a compile (SERVICE-DEFINITION A7, A9, A10).
            */}
            <p className="lede">Connect a source read-only and start each import yourself. TAVONEL records the revision of every file it imports, so the compiled World stays traceable to the system it came from, and nothing is compiled until you start the compile.</p>
            {/*
              BA-070. The unspaced em dash collided with its neighbours in mono
              ("health—configured"), and every other page on the site -- /sources, /evidence --
              uses a spaced one. Spaced is the site rule; this is it applied.
            */}
            <p className="fine">Connection health — configured, expired or unreachable — is reported in your workspace, where you can act on it.</p>
            {/*
              G2-005. The same sentence /pricing, /login, /security and /status carry, on the page
              that describes connecting a source, read from the same record they read. A page that
              names five connectors in the present tense and leaves the gate to be discovered after
              a click is the shape the notice exists to prevent.
            */}
            {activationPolicy.customerData.enabled ? null : (
              <p className="notice static" role="status">
                <strong>Connecting your own sources is arranged with us.</strong>{" "}
                {activationPolicy.customerData.reason}{" "}
                <Link href="/contact">Request access</Link> to arrange it, or{" "}
                <Link href="/explore">open the public Compiled World</Link> to see what a connected
                source turns into.
              </p>
            )}
          </div>
        </div>

        <div className="body">
          <div className="stack"><h2 id={sections[0].id}>What connects.</h2></div>
          <div className="stack">
            {/*
              BQ-106. One presentation, not two.

              This section rendered a five-row table of exactly the connectors the two card grids
              below it describe -- source system, how it connects, what that means -- and then
              described each of them again. At 390px the table stacked, so a reader met every
              connector twice, in twelve rows, before reaching the cards that answer the question
              they came with. The cards are the presentation: they carry the scopes, the deletion
              behaviour and the cursor, which is what a reviewer is actually here for. What stays
              is the part the table was for and the cards are not -- the count and the absences.

              `SUPPORT_ROWS` is still derived from `OAUTH_CONNECTOR_PROVIDERS` and still throws
              when a provider has no row, so the completeness check is untouched by not rendering
              it, and the count below is read from it rather than typed.
            */}
            {/*
              S6-17 item 1 (G1-COPY). "5 source systems connect today" sold a connection a new
              customer cannot make (SERVICE-DEFINITION A6, D19; masterplan v5 #48). The sentence is
              the SERVICE-DEFINITION 4.3 pilot-layer wording, and the list names the systems that
              have a connector with neither a count nor a "today".
            */}
            <p>
              Uploading and compiling your own sources open for a workspace once its owner accepts the processing terms. The systems with a connector are{" "}
              {SUPPORT_ROWS.slice(0, -1).map(([name]) => name).join(", ")} and{" "}
              {SUPPORT_ROWS.at(-1)![0]}. Each is described below, with the access it is given and
              what happens when a file moves or disappears.
            </p>
            <p className="fine">
              That is the whole list. {NO_CONNECTOR.slice(0, -1).join(", ")} and{" "}
              {NO_CONNECTOR.at(-1)} have no connector here. Where such a system keeps its files in
              one of the cloud drives below, or exports to a directory or a bucket, that path works;
              the system&rsquo;s own API is not read.
            </p>
            {/*
              BQ-106. The legend for the tier chip every card below carries.

              It was an eight-character label in the corner of a card with nothing anywhere saying
              what its two values mean -- and they mean the thing a security reviewer opened the
              page to find out, which is who holds the credential.
            */}
            <dl className="connector-legend">
              <div>
                <dt>Read-only</dt>
                <dd>We hold an OAuth grant scoped to reading, run the sync, and never write back.</dd>
              </div>
              <div>
                <dt>Customer-run</dt>
                <dd>You run the import agent inside your network, and the storage credential never leaves it.</dd>
              </div>
            </dl>
          </div>
        </div>

        <div className="body">
          <div className="stack"><h2 id={sections[1].id}>Cloud document systems.</h2></div>
          <div className="stack">
            <div className="connector-public-grid">{OAUTH.map((connector) => (
              <article key={connector.name}>
                <span className="st">{connector.access}</span>
                <h3>{connector.name}</h3>
                <p className="integration-summary">{connector.description}</p>
                <details className="integration-technical">
                  {/* BA-071: the site writes "and" in every other fold label. */}
                  <summary>Security and sync details</summary>
                  <dl className="integration-facts">
                    <div><dt>Scopes requested</dt><dd><code>{(OAUTH_CONNECTOR_SCOPES[connector.provider] ?? []).join(" ")}</code></dd></div>
                    <div><dt>Writes back</dt><dd>Never. Discovery and download only.</dd></div>
                    <div><dt>Deletion</dt><dd>{connector.deletion}</dd></div>
                    <div><dt>Incremental cursor</dt><dd>{connector.cursor}</dd></div>
                  </dl>
                </details>
              </article>
            ))}</div>
            <p className="fine integration-footnote">Verify the provider account in Workspace before the first sync. Connection health and lifecycle evidence stay with the connection.</p>
          </div>
        </div>

        <div className="body">
          <div className="stack"><h2 id={sections[2].id}>File and object storage.</h2></div>
          <div className="stack">
            <p className="lede">Use a <a href="/developer/tavonel-source-agent.py" download>local source agent</a> for folders and buckets that stay inside your network. You run it yourself: create the connection in Workspace, then point the agent at one folder or bucket.</p>
            <div className="chain">{INFRA.map(([name, level, description]) => <article className="link" key={name}><span className="st">{level}</span><h3>{name}</h3><p>{description}</p></article>)}</div>
            <details className="integration-technical">
              <summary>Operating the agent</summary>
              <dl className="integration-facts">{AGENT_OPERATIONS.map(([term, detail]) => <div key={term}><dt>{term}</dt><dd>{detail}</dd></div>)}</dl>
              <p className="fine">The full runbook, with the error-message table, is
                <a href="/developer/source-agent-operations.md">source-agent-operations.md</a>.</p>
            </details>
            {/* BA-061: this paragraph is now the "Monitoring" row of the fold above. */}
          </div>
        </div>

        {/*
          G1-010 / G2-005. The primary was "Connect a source" pointing at /login -- the one action
          the closed gate refuses, offered as the page's loudest control. It is the site's access
          action now, resolved from the same record as the notice above, so this page cannot end on
          a promise the notice two screens up has already withdrawn.
        */}
        <div className="actions"><PublicPrimaryCta className="btn" /><Link className="btn ghost" href="/developers">Developer setup</Link></div>
      </div></section>
    </PublicPageShell>
  );
}
