





import "@/app/tavonel-public.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import type { Metadata } from "next";
import { routeViewport } from "@/lib/v34/route-metadata";
import PolicyLayout from "@/components/policy-layout";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";
import LegalOperatorDisclosure from "@/components/legal-operator-disclosure";
import Link from "next/link";
import { LEGAL_DRAFT_NOTICE, LEGAL_EFFECTIVE_DATE, LEGAL_LAST_UPDATED } from "@/lib/operations";
import { RETENTION_SCOPE_CLAIM } from "@/lib/security-claims";
import processingTerms from "@/public/policy/processing-terms-2026-09-30.json";

/*
  G2-020 (SD-07). The legal basis for each purpose, named per framework.

  This notice described what is collected and why, and named no framework at all -- while Paddle
  sells globally, which means an EU or UK buyer's reviewer reads this page and finds no Art. 6
  basis, no supervisory-authority route and no cookie table. The purposes below are the ones the
  "Why we process it" paragraph already states; what is new is the two columns saying under which
  rule each one happens.

  Korea's PIPA and the GDPR do not share a vocabulary, and collapsing them into one word per row
  would be wrong under one of the two. Each row carries both.
*/
const LEGAL_BASES: ReadonlyArray<readonly [string, string, string]> = [
  [
    "Authenticate you and bind your workspace",
    "Performance of a contract (Art. 6(1)(b))",
    "Necessary to perform the service contract (PIPA Art. 15(1)4)",
  ],
  [
    "Compile the sources you upload or connect, and return the result with its evidence",
    "Performance of a contract (Art. 6(1)(b))",
    "Necessary to perform the service contract (PIPA Art. 15(1)4)",
  ],
  [
    "Secure and operate the service, and investigate abuse and incidents",
    "Legitimate interests (Art. 6(1)(f)) — keeping a multi-tenant service safe, weighed against your interests",
    "Necessary for our legitimate interests, which demonstrably outweigh yours (PIPA Art. 15(1)6)",
  ],
  [
    "Answer an inquiry you send us",
    "Steps at your request before a contract (Art. 6(1)(b)), or legitimate interests (Art. 6(1)(f))",
    "Consent, given by sending the inquiry (PIPA Art. 15(1)1)",
  ],
  [
    "Record and reconcile a payment, and keep the transaction record",
    "Legal obligation (Art. 6(1)(c))",
    "Required by law, including the Korean commercial and tax retention duties (PIPA Art. 15(1)2)",
  ],
  [
    "Measure visits on public marketing pages",
    "Consent (Art. 6(1)(a)), withdrawable at any time",
    "Consent to an access-analysis tool (PIPA Art. 15(1)1)",
  ],
];

/*
  G-4 (directory submission, 2027-01-01). What an AI host sends over /api/mcp, why, and what is kept.
  Traced in code, not written as policy: no period appears here that no code applies. The audit purge
  route is not scheduled (vercel.json), key rows are revoked and never deleted, and model-attempt
  receipts refuse UPDATE and DELETE, so those rows say no fixed period.
*/
const MCP_RECEIVED: ReadonlyArray<readonly [string, string, string]> = [
  [
    "Tool calls: the tool's name and its arguments, such as your question or search text, World, source and evidence identifiers, dates, and, for a proposed grouping, World names and source identifiers",
    "Run the call and return its result",
    "Used while the request is handled. The connector does not write your question or search text to our database or application logs. A proposed grouping travels inside its approval link, which works for 15 minutes; we do not store the grouping itself, and an approval queues compilation of the chosen sources",
  ],
  [
    "A one-way SHA-256 hash of a question or search text, where a search model call is recorded. Someone who already has the exact text can match it",
    "Keep a record of model calls",
    "No fixed period. These records cannot be edited and are not deleted on a schedule",
  ],
  [
    "Connection details: the name and redirect addresses the host registers, your consent, and the keys issued to it",
    "Show you what is asking for access, issue and revoke access, and keep a history of it",
    "An access key works for 1 hour and is stored only as a hash. Where connections are renewed automatically, a renewal token works for up to 30 days from its last use. The key's record, with the client's name, stays after it expires or is revoked, with no fixed deletion period",
  ],
  [
    "Call records: method, tool name, status and result code, duration, a request identifier and a workspace reference, without arguments or results. Also usage and rate-limit counts",
    "Operate and secure the service, apply limits and investigate abuse",
    "No fixed period is applied to the records or usage counts",
  ],
  [
    "Network data: IP address and client software, as any web request carries them",
    "Deliver the request, limit sign-in abuse (the address is counted as a keyed hash) and investigate incidents",
    "Held in our hosting provider's request logs for the provider's period. We publish no day count",
  ],
];

/*
  G2-020. The cookie table, as cookies rather than as prose.

  The analytics paragraph below is accurate and complete and is still not a cookie table: a
  reviewer answering "what does this site set" had to translate a paragraph into rows. What is
  listed is what the code sets -- `lib/marketing-analytics.ts` holds the consent key and the
  180-day lifetime, Google Analytics and Microsoft Clarity set their own first-party cookies only
  after that consent and only on the public marketing paths, and the Vercel analytics behind the
  env flag is same-origin and sets none.
*/
const COOKIES: ReadonlyArray<readonly [string, string, string, string]> = [
  [
    "Analytics preference",
    "Ours, first-party",
    "Remembers whether you allowed or declined website analytics, so you are not asked twice",
    "180 days",
  ],
  [
    "Google Analytics",
    "Google, first-party",
    "Counts visits and selected interactions on public marketing pages. Set only after you allow analytics, and never on the sign-in or workspace pages",
    "180 days",
  ],
  [
    "Microsoft Clarity",
    "Microsoft, first-party",
    "Records how public marketing pages are used — clicks, scrolling, pointer movement — and replays the page as it rendered. Loaded only after you allow analytics, and never on the sign-in or workspace pages. Form field contents are masked in every mode",
    "1 year and 1 day, as Microsoft documents them",
  ],
  [
    "Vercel website analytics",
    "Vercel, same-origin",
    "Counts page views on public marketing pages unless you decline analytics, and selected clicks only after you allow it. Sets no cookie and stores nothing on your device",
    "No cookie",
  ],
  /*
    P2-34 (ANALYTICS-ACTIVATION-2026-10-17 §4.5 item 5, approved under D-21). The two "similar
    storage" keys the site writes itself. Both are sessionStorage and neither is read by anything
    that sends: `tavonel.funnel-log` is `lib/funnel-events.ts` `LOG_KEY` (written by
    `trackFunnel`, read by nothing outside it), and `tavonel.first-touch.v1` is
    `lib/recipe-intent.ts` `ATTRIBUTION_KEY` (written on /login by `rememberFirstTouch`, read only
    by `readFirstTouch` in the same file). `lib/legal-terms-consistency.test.ts` (P2-34) holds both facts.
  */
  [
    "tavonel.funnel-log",
    "Ours, session storage",
    "A record of the interactions in this tab. Not sent",
    "Until you close the tab",
  ],
  [
    "tavonel.first-touch.v1",
    "Ours, session storage",
    "The campaign parameters of the sign-in address you arrived on, if it had any. Not sent",
    "Until you close the tab",
  ],
  [
    "Sign-in session",
    "Supabase, first-party",
    "Keeps you signed in to your workspace. Strictly necessary, and set only when you sign in",
    "The session",
  ],
];

export const viewport = routeViewport("/privacy");

export const metadata: Metadata = {
  // Each page declares its own address. Without this every route inherited the root
  // canonical ("/"), so a crawler was told 22 distinct pages were all the homepage.
  alternates: { canonical: "/privacy" },
  openGraph: { url: "/privacy", type: "website", siteName: "TAVONEL" }, title: "Privacy notice — TAVONEL", description: "How TAVONEL handles account, document, billing and inquiry data." };

export default function PrivacyPage() {
  return <PolicyLayout path="/privacy" title="Your documents are inputs. TAVONEL itself does not train on them." effective={LEGAL_EFFECTIVE_DATE} lastUpdated={LEGAL_LAST_UPDATED} closing={<Link className="btn ghost" href="/contact">Ask a privacy question</Link>} intro={<>This notice explains the production data path for the TAVONEL service. TAVONEL does not sell personal data or use customer document contents to train shared models. That covers TAVONEL&apos;s own use: model-training terms are not confirmed for every provider on the <a href="/subprocessors#training-terms">Subprocessors</a> page.</>}>
    <BreadcrumbJsonLd trail={[{ name: "Privacy notice", path: "/privacy" }]} />
    <p className="fine">{LEGAL_DRAFT_NOTICE}</p>
    {/*
      G2-020. Which laws this notice is written under, said first.

      Naming them is not a claim of certification or of an adequacy finding; it is telling a
      reader which rules we think apply to them so they can check this document against the right
      ones. Korea is where the operator and the database are; the GDPR and the UK GDPR apply
      because Paddle sells to the EEA and the UK.
    */}
    <h2>Which laws this notice is written under</h2><p>TAVONEL is operated from the Republic of Korea and this notice is written under the Personal Information Protection Act (PIPA). Where you are in the European Economic Area or the United Kingdom, the GDPR and the UK GDPR also apply to the processing described here, and the table of legal bases below states the basis under each. We are the processor for the personal data inside the documents you upload or connect, and you are the controller of it, under the <a href={processingTerms.processing.path}>processing addendum</a> your workspace owner accepts with the <Link href="/terms">self-service terms</Link>. We are the controller of your account, billing and inquiry data.</p>
    <h2>What we collect</h2><ul><li>Account identifiers from Google OAuth.</li><li>Workspace and entitlement metadata.</li><li>Source files you deliberately upload.</li><li>A source&apos;s display name, where an upload sends one (see Source file names).</li><li>Derived OCR, citation and knowledge artifacts.</li><li>Security and operational logs.</li><li>Billing identifiers supplied by Paddle.</li><li>The name, work email, optional company or organization, inquiry type, selected plan when you arrive from Pricing, optional qualification answers, interface language and message you submit through the contact form.</li></ul>
    <h2>Why we process it</h2><p>We process data to authenticate users, compile and return knowledge packages, secure and operate the service, provide support, prevent abuse, maintain transaction records and comply with law. We do not request sensitive source documents through the public inquiry form.</p>
    <h2>The legal basis for each purpose</h2>
    <div className="table-scroll" tabIndex={0}>
      <table className="docs-table" aria-label="Legal basis for each processing purpose">
        <thead><tr><th scope="col">Purpose</th><th scope="col">GDPR and UK GDPR</th><th scope="col">Korea (PIPA)</th></tr></thead>
        <tbody>{LEGAL_BASES.map(([purpose, gdpr, pipa]) => <tr key={purpose}><th scope="row">{purpose}</th><td>{gdpr}</td><td>{pipa}</td></tr>)}</tbody>
      </table>
    </div>
    <p>Where a row says consent, you can withdraw it at any time without affecting the service or the lawfulness of what was done before you withdrew it. Where a row says legitimate interests, you can object: write to <a href="mailto:privacy@tavonel.com">privacy@tavonel.com</a> and we will tell you what we weighed and whether the objection changes the answer.</p>
    <h2>Storage and lifecycle</h2><p>Document bytes are stored in tenant-scoped Cloudflare R2 quarantine and immutable result paths, not in the application database. Supabase stores account, entitlement and proof metadata. A source is written once under a content hash and is never rewritten: editing a file produces a second version rather than replacing the first, so deletion, not overwriting, is the only way source material leaves. Data remains until workspace deletion, a verified deletion request, or a legal retention duty applies. Immutable document artifacts carry a configured recovery protection of 28 days from their creation, during which the storage provider refuses their removal.</p>
    {/*
      S04. The audit asked for a retention and deletion policy per class of data, with a
      completion time. What follows is what the code does today, traced route by route, written
      as mechanics rather than as a policy -- because the policy numbers do not exist, and
      inventing a day count on a privacy notice is the exact failure the evidence rule names.

      What was read to write it. `app/api/v1/oauth-connectors/connections/[id]/route.ts`: the
      disconnect deletes the stored refresh-token envelope through `deleteOAuthVaultSecret` and
      returns 503 without revoking if that delete fails. `lib/connector-source-access.ts`: a
      suspension row blocks the source on the next request, and a check that cannot complete is
      a refusal, not a pass. `lib/developer-store.ts`: `revokeFoundationConnection` sets the
      status to revoked and writes an audit row -- it does not delete the connection row.

      2026-09-30. Source deletion (`app/api/documents/[id]/lifecycle`, owner or admin) ships
      before this text does. The two day counts are configuration, not measurements: the R2
      `immutable/` age lock is 28 days, and a verified request becomes purge-eligible 30 days
      later, after which the sweeper HEADs each object and refuses to report a removal it cannot
      verify. They are the numbers the processing addendum states, and
      `lib/trust-page-answers.test.ts` reads them from that document. Workspace deletion still
      begins with a person, and no erasure certificate is issued.
    */}
    <h2>What deletion does, step by step</h2><p>Disconnecting a source connection deletes the stored provider refresh token immediately, before the connection is marked revoked. If that deletion fails, the disconnect returns an error rather than reporting success. Removing a source from a connected Google Drive, Dropbox or OneDrive/SharePoint account, or losing access to it, suspends it — and a suspended source is refused on the next answer, source-byte read, export and promotion, with no wait for a background reindex. The connection record itself is kept, marked revoked, alongside the append-only audit row for the act. With the local-folder upload agent, a file deleted from the folder is not removed or suspended on its own: its uploaded document stays until a workspace owner or administrator requests its deletion, as described next.</p><p>A workspace owner or administrator can request deletion of an uploaded source through the service. Everything else begins with a verified request to <a href="mailto:privacy@tavonel.com">privacy@tavonel.com</a>. A verified deletion request restricts use of the affected material, which becomes eligible for physical purge 30 days after the request. Each removal is then independently verified before it is reported. We confirm the scope and outcome in writing. The 28-day recovery protection and the 30-day eligibility are configured periods, not a guaranteed completion deadline. No fixed operational completion period is published. Timing depends on the material covered by the request, any applicable legal hold or retention duty, and the provider-backup lifecycle described below.</p><p>Provider backups are the slowest part: a copy of a deleted database row can survive in the database provider’s own backups until those age out on the provider’s schedule, and we publish no day count for it, because that schedule is the provider’s and we have not verified one against our own project. Operational and security logs are kept for security and abuse investigation and have no published retention period either.</p><p>A signed deletion certificate is not issued today.</p>
    {/* SD-11. The two components that hold document bytes are named with their regions here too,
        because a reader of the privacy notice should not have to open a second page to learn
        where their documents are processed. The values are the ones /subprocessors publishes. */}
    <h2>International processing</h2><p>Supabase is configured in Seoul, and so are the Vercel serverless functions that serve this site. The content-disarm service that scans every source for malware before anything downstream reads it runs on Google Cloud Run in Seoul, orchestrated by a Cloudflare worker on Cloudflare&apos;s edge. What it does next depends on the format. MD, TXT, CSV and JSON files are not rasterized and are not sent to OCR: the service checks that each is valid text of its format and keeps it as UTF-8 text, removing a byte-order mark and normalizing line endings. Every other accepted format is rebuilt as a sanitized, rasterized PDF. The OCR that reads the sanitized PDF runs on Mistral&apos;s OCR API, which fixes no region for the reading; the RunPod GPU reader it replaced stays configured as the fallback reader, and The search models that embed and rerank document passages and the questions you ask run on Cloudflare Workers AI, and TAVONEL pins no region for them. As an optional pilot evaluation in shadow mode, for allow-listed evaluation workspaces only, the RunPod reader also receives the sanitized PDF after Mistral has read it and sends images of its pages to OpenGateway&apos;s API (model sionic-ai/jev-omni) for page-type classification. That second reading is discarded and the classification does not change your result; classification scores and usage counts are recorded. OpenGateway may process outside Korea, and TAVONEL has not confirmed its processing region, retention or model-training terms. TAVONEL is withdrawing OpenGateway from this evaluation: the replacement sends the page images to Mistral AI instead and is switched off until TAVONEL turns it on, and an earlier reader image can still send to OpenGateway until it is replaced. Cloudflare, Mistral AI, RunPod, Resend, Google, Microsoft and Paddle may process limited data through global infrastructure or support systems outside Korea. The exact processor, purpose, data category and region are listed on the subprocessors page. Cloudflare R2 location hints are best-effort and are not a promise of Korean data residency, and no data residency is guaranteed.</p>
    <p>{RETENTION_SCOPE_CLAIM}</p><h2>Source file names</h2><p>An upload confirmation can carry an optional display name for the source (displayFilename). TAVONEL&apos;s web upload can send the file&apos;s name this way, without the folder it was picked from. That is switched off today, and TAVONEL&apos;s other upload clients do not send it. A program calling the API can send one. Where one is sent, we store it with the source in our database, without its folder path and limited to 160 characters, and return it with source lists, evidence and citations to an AI host you connect over MCP, which may pass it to its model provider. A file name can contain personal data, so leave it out if it should not be kept. A deletion request for the source removes the stored name at once; a provider&apos;s backups follow the provider&apos;s schedule.</p>
    <p>Zero Data Retention is active on TAVONEL&apos;s Mistral account. The worker sends the sanitized PDF inside the OCR request itself, as a Base64 document to Mistral&apos;s /v1/ocr endpoint, and never uploads it to Mistral&apos;s /v1/files endpoint, which is outside that guarantee, so there is no upload and no delete call. Zero Data Retention is Mistral&apos;s own commitment for the account, not a TAVONEL control, and it does not fix a processing region. Mistral&apos;s terms also allow it to use API input and output to improve its models unless the account opts out. On TAVONEL&apos;s account, the setting that allows API calls to be used to train Mistral&apos;s models was switched off when checked in Mistral&apos;s admin console on 18 December 2026. Labs models, which that setting does not cover, were not enabled.</p>
    <p>The processing addendum does not execute the European Commission&apos;s Standard Contractual Clauses, the UK International Data Transfer Addendum or a transfer impact assessment for you. Where a transfer of personal data in a customer&apos;s documents requires one of those or another transfer instrument, we agree it with that customer before processing the affected documents, and the self-service terms exclude that data until it is agreed. Ask <a href="mailto:privacy@tavonel.com">privacy@tavonel.com</a> to arrange it and for details of the providers relevant to your use.</p>
    <p><b>Planned, not active.</b> TAVONEL is considering DeepInfra, a United States company, as an optional provider for reranking search results only. It receives no data today. It is switched off by default until TAVONEL approves a pilot and confirms a data processing agreement. See <a href="/subprocessors#planned">what is planned</a>.</p>
    {/*
      B-1 (pre-submission, 2026-12-22). The notice said nothing about the MCP connector, so a reviewer
      of a directory listing found no statement that a connection creates a credential or that tool
      results leave TAVONEL for a third-party AI host. The facts below are the ones /docs/mcp states:
      `tvnl_mcp_` keys are listed under Workspace > Developers and revoked there, and reconnecting the
      same client replaces its earlier key. A rotation is deliberately not claimed: the rotate route
      mints a `tvnl_live_` key, so it is not a way to renew a connector key.
      `lib/legal-terms-consistency.test.ts` holds the wording.
    */}
    <h2>MCP and external AI host connectors</h2><p>A signed-in member of your workspace can connect it to an AI host of their choosing, such as Claude or ChatGPT, through TAVONEL&apos;s read-only MCP connector. Approving a connection creates an access key for that client, in the form tvnl_mcp_…, bound to your workspace and limited in time. It is listed with the client&apos;s name under Workspace › Developers, where you can revoke it at any time and the client stops working at once. Connecting the same client again replaces its earlier key. We record when a key is created, used and revoked in our security and operational logs.</p><p>The connector can only read. The host can list and count your sources and list your active Worlds, search, ask questions, read evidence, objects, relations, facts, revisions and what changed between them, check compile jobs and review status, get a package descriptor, and draft a grouping of your sources into Worlds for you to approve in your browser. It cannot upload, compile, activate or delete anything. What those tools return, such as document excerpts, citations, answers drawn from your documents and any stored source display name, is transmitted to the external AI host you connected, so that it can show the result to you or use it in its reply. We do not choose the host and we do not control what it does with that content once it leaves TAVONEL.</p><p>The host&apos;s own processing is governed by its provider&apos;s terms and privacy policy, not by this notice. The provider, for example Anthropic for Claude or OpenAI for ChatGPT, is the one you chose and is not listed among the processors we engage. Read those terms before you connect, and connect only content you are allowed to share with that provider. Revoking a key stops further transmission from us. It does not recall content the host has already received: ask the provider about that.</p>
    <h3>What we receive from the AI host</h3>
    <p>The host sends us only what it puts into a call to the connector. The host decides what that is, so a question can carry text from your conversation with it.</p>
    <div className="table-scroll" tabIndex={0}>
      <table className="docs-table" aria-label="Data received from an AI host">
        <thead><tr><th scope="col">What we receive or record</th><th scope="col">Why</th><th scope="col">Kept for</th></tr></thead>
        <tbody>{MCP_RECEIVED.map(([data, purpose, life]) => <tr key={data}><th scope="row">{data}</th><td>{purpose}</td><td>{life}</td></tr>)}</tbody>
      </table>
    </div>
    <p>To answer searches and questions, your question or search text, and the document passages being ranked for it, go to the search models that TAVONEL runs on Cloudflare Workers AI. Supabase runs the database search, and Vercel hosts the endpoint. See the <a href="/subprocessors">Subprocessors</a> page.</p>
    <h2>Optional website analytics</h2><p>With your permission, Google Analytics uses first-party cookies to measure visits and selected interactions on public marketing pages. It receives a pseudonymous browser identifier, device information, a public page address without query parameters, and the referring website origin. We do not send document contents, filenames, questions, account identifiers or workspace events to Google Analytics. Advertising personalization and Google signals are disabled. Your choice and analytics cookies expire after 180 days. You can decline without affecting the service, or withdraw permission using Analytics preferences on a public page. Google may process analytics data outside Korea. With the same permission, Microsoft Clarity records how public marketing pages are used — clicks, scrolling and pointer movement — and replays the page as it rendered, so we can see where readers get stuck. It receives a pseudonymous visitor and session identifier, the public page address, device and browser information, and those interactions. Form field contents are masked in every Clarity mode, its advertising storage is denied, so Clarity sets no advertising cookie and shares nothing with Microsoft Advertising, and we do not send document contents, filenames, questions, account identifiers or workspace events to Clarity. Microsoft may process this data outside Korea. Vercel Web Analytics, run by our hosting provider, counts page views on public marketing pages without cookies or storage on your device. It stops if you decline analytics. With your permission it also counts the same selected interactions. It receives the page address without query parameters, the referring address, your browser, operating system and device type, and an approximate location derived from the request. Vercel tells visits apart with a hash of the request that it discards after 24 hours. We do not send document contents, filenames, questions, account identifiers or workspace events to Vercel Web Analytics.</p>
    {/* G2-020. The cookie table the analytics paragraph above was standing in for. */}
    <h2>Cookies and similar storage</h2>
    <div className="table-scroll" tabIndex={0}>
      <table className="docs-table" aria-label="Cookies and similar storage">
        <thead><tr><th scope="col">What</th><th scope="col">Set by</th><th scope="col">What it does</th><th scope="col">Kept for</th></tr></thead>
        <tbody>{COOKIES.map(([name, setter, purpose, life]) => <tr key={name}><th scope="row">{name}</th><td>{setter}</td><td>{purpose}</td><td>{life}</td></tr>)}</tbody>
      </table>
    </div>
    <p>Nothing in the analytics rows is set before you choose. Decline and no analytics cookie is written and no analytics request is sent. You can change your mind from Analytics preferences on any public page. There is no advertising cookie, no cross-site tracking pixel and no third-party cookie on this site.</p>
    <h2>Your choices</h2><p>You may request access, correction, export, restriction or deletion by writing to <a href="mailto:privacy@tavonel.com">privacy@tavonel.com</a>. We verify the requester before acting. Security reports should go to <a href="mailto:security@tavonel.com">security@tavonel.com</a>.</p>
    {/*
      G2-020. The complaint route, and the representative we have not appointed.

      A notice that lists rights and no route to enforce them against us is half a notice. The
      Art. 27 representative is stated as absent rather than omitted: an EEA buyer's reviewer
      checks for one, and "not appointed" is a fact they can weigh, while silence is one they have
      to chase. No DPO is appointed either, and PIPA's designation is the operator themselves.
    */}
    <h2>If you want to complain</h2><p>Write to <a href="mailto:privacy@tavonel.com">privacy@tavonel.com</a> first — it is read by the person who can act on it. If that does not resolve it, you can complain to a supervisory authority. In Korea that is the Personal Information Protection Commission, including through the Korea Internet &amp; Security Agency&apos;s privacy call centre (118). In the European Economic Area it is the supervisory authority of the country you live or work in, or where the issue happened. In the United Kingdom it is the Information Commissioner&apos;s Office. You do not have to come to us first, and doing so does not affect that right.</p>
    <h2>Representatives</h2><p>No representative under Art. 27 of the GDPR or of the UK GDPR is appointed, and no data protection officer is appointed: neither is required of us at this scale, and we state that rather than leave it for you to find out. The privacy contact below is the person who answers a request, and the personal information protection officer under PIPA is the operator named there.</p>
    <h2>Children</h2><p>This service is for organizations and the people who work in them. It is not directed at children, we do not knowingly collect personal data from anyone under 14 (or under 16 in the EEA and the United Kingdom, where a member state has not set a lower age), and we do not offer a child-facing account. If you believe a child&apos;s personal data has reached us, write to <a href="mailto:privacy@tavonel.com">privacy@tavonel.com</a> and it will be deleted.</p>
    <h2>Contact</h2><p>Privacy inquiries: <a href="mailto:privacy@tavonel.com">privacy@tavonel.com</a>.</p><LegalOperatorDisclosure />
  </PolicyLayout>;
}
