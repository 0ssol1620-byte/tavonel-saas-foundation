





import "@/app/tavonel-public.css";
import "@/app/tavonel-trust.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import type { Metadata } from "next";
import { routeViewport } from "@/lib/v34/route-metadata";
import PolicyLayout from "@/components/policy-layout";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";
import { LEGAL_DRAFT_NOTICE, LEGAL_EFFECTIVE_DATE } from "@/lib/operations";
export const viewport = routeViewport("/subprocessors");

export const metadata: Metadata = {
  // Each page declares its own address. Without this every route inherited the root
  // canonical ("/"), so a crawler was told 22 distinct pages were all the homepage.
  alternates: { canonical: "/subprocessors" },
  openGraph: { url: "/subprocessors", type: "website", siteName: "TAVONEL" },
  title: "Subprocessors — TAVONEL",
  description: "Every third-party service permitted to process TAVONEL account, document, billing or inquiry data, and what each one receives.",
};
/*
  BA-162. The fourth field is where the provider processes data, which is the one column a DPA
  reviewer needs and the one this page did not have -- while §6 of the served DPA incorporates this
  page by reference as the authoritative list and §10 sends the reader here for "the exact
  processor, purpose and data category".

  SD-11 and G2-021, 2026-09-16. The region column said "global infrastructure; may process outside
  Korea" for five of seven rows, including both of the components that actually hold document
  bytes. "We do not guarantee residency" and "we will not say where" are different statements and
  only the first is defensible, so every region below is now the region the deployment is
  configured for, read out of the configuration rather than remembered:

    Supabase              the project is provisioned in Seoul (`/privacy`, `/security`)
    Vercel                `nextjs/vercel.json` -> "regions": ["icn1"] (Seoul)
    Google Cloud Run      `quarantine-sidecar/cdr-cloudrun/service.yaml` ->
                          cloud.googleapis.com/location: asia-northeast3 (Seoul)
    Cloudflare            R2 bucket location hint, best-effort; the Worker runs on the edge
    RunPod                no region is pinned in this deployment's configuration -- so the row
                          says that, rather than implying a region we have not set

  A configured region is still not a residency guarantee: a provider's own control plane, support
  systems and backups are outside what our configuration decides, and `/privacy` and `/security`
  say the same. What changed is that a reviewer can now name the two regions the bytes are
  processed in.

  G2-022. The content-disarm service was attributed to Cloudflare alone, which is wrong in the
  half that matters. `quarantine-sidecar/foundation-cdr-worker` is a Cloudflare Worker that reads
  the quarantined object from R2 and orchestrates; the sanitizer itself is the IAM-only PDFium and
  ClamAV service on Google Cloud Run in asia-northeast3, and the file bytes travel from the Worker
  to that service directly. So Google Cloud processes document bytes, and a Google row whose data
  class was "account identity and authentication events" understated it by a wide margin. It is a
  separate row from the Google identity and analytics row because it is a different service, a
  different data class and a different region.

  G2-038. Vercel's purpose gains website analytics. `/privacy` disclosed the cookieless Vercel
  analytics and this page's Vercel row listed hosting only, so the one processing purpose a
  reader would have looked for here was the one missing.
*/
const PROCESSORS = [
  ["Supabase", "Authentication, database and authorization metadata", "Account, workspace, entitlement and proof metadata, and a source's display name where an upload sends one", "Seoul (project region)"],
  ["Vercel", "Website and serverless application hosting, and cookieless website analytics", "Requests, operational logs, application metadata, public-page views unless a visitor declines analytics, and selected interactions with analytics consent (no workspace events)", "Seoul (icn1) for serverless functions, set in deployment configuration. Requests reach it through Vercel's global edge network."],
  ["Cloudflare", "DNS, R2 object storage, the worker that orchestrates content disarm, and the search models (Workers AI) that embed and rerank document passages and questions", "Uploaded source bytes, sanitized derivatives, document text passages and search questions", "The R2 bucket carries an Asia-Pacific location hint, which is best-effort and is not a residency guarantee. The workers and the search models run on Cloudflare's network, and TAVONEL pins no region for them."],
  ["Google Cloud", "Content disarm and reconstruction: the IAM-only PDFium and ClamAV service that scans every source for malware before anything downstream reads it. MD, TXT, CSV and JSON files are checked and kept as UTF-8 text without rasterizing; every other accepted format is rebuilt as a sanitized, rasterized PDF.", "Uploaded source bytes and the sanitized PDF or UTF-8 text produced from them", "Seoul (asia-northeast3), set in the service configuration"],
  ["RunPod", "Scale-to-zero GPU OCR", "Sanitized document candidates and processing telemetry", "Not pinned. The endpoints are addressed by id and TAVONEL sets no region for them, so we do not state one."],
  ["Mistral AI", "OCR: reads the sanitized PDF of a source and returns each page's text and layout. Page-type classification for evaluation workspaces is built, but switched off.", "Sanitized PDF, with no file name, account identity or original upload, and the OCR request's own metadata.", "Global infrastructure. Processing may take place outside Korea. Mistral fixes no region for this service.", "If classification is switched on, Mistral also receives images of sanitized pages, with fixed questions and numeric page features. It would replace OpenGateway."],
  // Withdrawal (2026-12-23): jev_gate.py no longer calls this host. The row stays until the reader image built from that change is the only one running.
  // Former route: CDR worker shadow leg -> RunPod reader -> workers/foundation-ocr-gpu/jev_gate.py. Region, retention and training terms are unconfirmed.
  ["OpenGateway", "Being withdrawn. Optional pilot evaluation in shadow mode, for allow-listed evaluation workspaces only: page-type classification with the model sionic-ai/jev-omni. The classification does not change your result.", "An image of each evaluated page of the sanitized PDF, sent by the RunPod reader with fixed questions and numeric page features.", "Not confirmed. TAVONEL sets no region for it and has not confirmed its retention or model-training terms.", "No file name, account identity or document identifier is added. The page images show what the pages contain."],
  // Listed ahead of use. lib/ask-vision-route.ts only records which pages would qualify; nothing calls Anthropic yet.
  ["Anthropic", "Optional page-image reading for Ask answers, with the model claude-sonnet-5-6. Off by default. No page image is sent today.", "Only when it is turned on: images of up to two pages of the sanitized PDF that hold evidence for a question, with the question and the retrieved passages.", "Not confirmed. TAVONEL has not confirmed the processing region, retention or model-training terms for it.", "The page images show what the pages contain."],
  ["Paddle", "Merchant-of-record billing when commercial mode is enabled", "Billing identity, checkout and subscription events", "Global infrastructure. Processing may take place outside Korea."],
  ["Resend", "Transactional inquiry delivery", "Inquiry name, work email, optional company, inquiry type, selected plan when arriving from Pricing, optional qualification answers, interface language and message", "Global infrastructure. Processing may take place outside Korea."],
  ["Sentry", "Server-side error reporting, only when it is switched on for a deployment", "Failed-request error messages, stack traces and route names. Headers, cookies, query strings, bodies, breadcrumbs and user identity are removed first. No document content is sent.", "Global infrastructure. Processing may take place outside Korea."],
  ["Google", "OAuth identity provider and optional, consent-based public website analytics", "Google account identity and authentication events. With analytics consent, pseudonymous browser identifiers, device information, public-page visits and selected interactions. No customer source contents or workspace events.", "Global infrastructure. Processing may take place outside Korea."],
  ["Microsoft", "Optional, consent-based public website analytics and session replay (Microsoft Clarity)", "With consent: a pseudonymous visitor and session identifier, public-page visits, clicks, scrolling and page snapshots. Form fields masked; advertising storage denied. No workspace content.", "Global infrastructure. Processing may take place outside Korea."],
] as const;
/*
  WO-SUBPROC-1, 2026-11-27. The gate-package cross-check found code paths this page did not name.
  The retrieval embedder and reranker (`lib/retrieval-runtime-config.ts`) receive passage text and the
  question; they are on Cloudflare Workers AI, not RunPod, since the 2026-12-12 cutover. The three OAuth connectors (`lib/connector-oauth.ts`) are
  read by TAVONEL only after a customer connects one, so they are listed apart from the services
  TAVONEL itself chose. `lib/legal-terms-consistency.test.ts` fails when an external origin appears
  in the code without a row here or a stated reason it receives no customer data.
*/
const CONNECTED = [
  ["Google Drive", "Google"],
  ["Dropbox", "Dropbox"],
  ["Microsoft OneDrive and SharePoint", "Microsoft"],
] as const;
// This page's own last change; LEGAL_LAST_UPDATED still dates /privacy and /refunds.
const SUBPROCESSORS_LAST_UPDATED = "2027-01-03";
export default function SubprocessorsPage() { return <PolicyLayout path="/subprocessors" title="Every service permitted to process your data." effective={LEGAL_EFFECTIVE_DATE} lastUpdated={SUBPROCESSORS_LAST_UPDATED} intro={<>A provider appearing here does not mean every feature is live. The status page states the active deployment mode.</>}>
  <BreadcrumbJsonLd trail={[{ name: "Subprocessors", path: "/subprocessors" }]} />
  <p className="fine">{LEGAL_DRAFT_NOTICE}</p>
  <p>Where each provider processes data, and the basis for any transfer outside Korea. Every region below is the region TAVONEL is configured for. Where nothing is configured, the row says so rather than naming one. A configured region is not a residency guarantee — a provider&apos;s own control plane, support systems and backups sit outside what our configuration decides — and the privacy notice carries the same statement about international processing.</p>
  <p>The components that hold your document bytes are named with their regions: the content-disarm service that scans every source for malware runs on Google Cloud Run in Seoul, orchestrated by a Cloudflare worker. It checks MD, TXT, CSV and JSON files as text, without rasterizing them or sending them to OCR, and rebuilds every other accepted format as a sanitized, rasterized PDF. The OCR that reads that PDF runs either on a RunPod endpoint whose region TAVONEL does not pin or on Mistral&apos;s OCR API, which fixes no region for it either. The search models that read passages of your documents and the questions you ask run on Cloudflare Workers AI, with no region pinned. As an optional pilot evaluation, for allow-listed evaluation workspaces only, the RunPod reader also sends page images of the sanitized PDF to OpenGateway. That provider is being withdrawn. Separately, page-image reading for Ask answers is off by default and sends nothing today. If it is turned on for a collection, page images of the sanitized PDF can also be sent to Anthropic.</p>
  <p>Zero Data Retention is active on TAVONEL&apos;s Mistral account. The worker sends the sanitized PDF inside the OCR request itself, as a Base64 document to Mistral&apos;s /v1/ocr endpoint, and never uploads it to Mistral&apos;s /v1/files endpoint, which is outside that guarantee, so there is no upload and no delete call. Zero Data Retention is Mistral&apos;s own commitment for the account, not a TAVONEL control, and it does not fix a processing region. Mistral&apos;s terms also allow it to use API input and output to improve its models unless the account opts out. On TAVONEL&apos;s account, the setting that allows API calls to be used to train Mistral&apos;s models was switched off when checked in Mistral&apos;s admin console on 18 December 2026. Labs models, which that setting does not cover, were not enabled.</p>
  <h2 id="ocr-routes">Where OCR sends your document</h2>
  <div className="table-scroll" tabIndex={0}>
    <table className="docs-table" aria-label="OCR routes">
      <thead><tr><th>Route</th><th>What is sent</th><th>Use today</th><th>Retention</th></tr></thead>
      <tbody>
        <tr><th scope="row">Mistral AI, /v1/ocr</th><td>The sanitized PDF, as Base64 inside the request</td><td>Production OCR</td><td>Zero Data Retention is active on TAVONEL&apos;s Mistral account</td></tr>
        <tr><th scope="row">Mistral AI, /v1/files</th><td>Nothing</td><td>Not used</td><td>Outside Mistral&apos;s Zero Data Retention</td></tr>
        <tr><th scope="row">RunPod GPU reader</th><td>The sanitized document</td><td>Fallback, still configured</td><td>Mistral&apos;s Zero Data Retention does not apply</td></tr>
      </tbody>
    </table>
  </div>
  <h2 id="training-terms">What is confirmed about model training</h2>
  <p>TAVONEL does not use your documents to train shared models. That is a statement about TAVONEL. Each provider that runs a model on your content has its own terms:</p>
  <div className="table-scroll" tabIndex={0}>
    <table className="docs-table" aria-label="Model-training terms by provider">
      <thead><tr><th>Provider</th><th>Document content it receives</th><th>Model training</th></tr></thead>
      <tbody>
        <tr><th scope="row">Mistral AI</th><td>The sanitized PDF, for OCR</td><td>Terms allow it unless the account opts out. The account setting was off when checked on 18 December 2026</td></tr>
        <tr><th scope="row">OpenGateway</th><td>Page images, for allow-listed evaluation workspaces only; being withdrawn</td><td>Not confirmed</td></tr>
        <tr><th scope="row">Anthropic</th><td>Nothing today; page-image reading is off by default</td><td>Not confirmed</td></tr>
        <tr><th scope="row">RunPod</th><td>Sanitized documents for fallback OCR</td><td>No provider term is stated on this page</td></tr>
        <tr><th scope="row">Cloudflare Workers AI</th><td>Passages and questions, for search</td><td>No provider term is stated on this page</td></tr>
      </tbody>
    </table>
  </div>
  <h2>Every processor</h2>
  <div className="processor-list is-prose">{PROCESSORS.map(([name,purpose,data,region,dataNote]) => <article key={name}><h3>{name}</h3><p><b>Purpose:</b> {purpose}</p><p><b>Data:</b> {data}</p>{dataNote ? <p>{dataNote}</p> : null}<p><b>Processing region:</b> {region}</p></article>)}</div>
  {/*
    s63 draft, 2027-01-03. A planned provider, deliberately outside PROCESSORS: that list is what is
    permitted to process data, and DeepInfra is not. No runtime code calls it. Sources read on
    2027-01-03: deepinfra.com/terms (last modified 2026-10-15) §7(b), deepinfra.com/privacy and the
    two model pages. The DPA at trust.deepinfra.com could not be read.
  */}
  <h2 id="planned">Planned, not active: DeepInfra</h2>
  <p><b>DeepInfra is not a subprocessor of TAVONEL today and receives no data.</b> It is an optional reranking provider that TAVONEL is considering. It is switched off by default until TAVONEL approves a pilot and confirms a data processing agreement.</p>
  <ul>
    <li><b>Purpose, if turned on:</b> reranking only, which orders retrieved passages by how relevant they are to a question. The models are Qwen/Qwen3-Reranker-4B or Qwen/Qwen3-Reranker-0.6B, both published under the Apache 2.0 license.</li>
    <li><b>Data, if turned on:</b> search questions and the document passages being ranked for them.</li>
    <li><b>Provider and region:</b> Deep Infra Inc., a United States company. Its privacy policy says data may be processed outside your country, specifically in the United States.</li>
    <li><b>Retention and training:</b> DeepInfra&apos;s terms last modified on 15 October 2026 state Zero Data Retention and no model training on customer data for models it hosts itself, with exceptions, including records kept for legal, security or abuse reasons. These are DeepInfra&apos;s own terms, not a TAVONEL control, and TAVONEL has not yet confirmed that they cover these two models on its account.</li>
    <li><b>Before any use:</b> the 30-day notice and right to object described under Change notice apply before customer data is sent.</li>
  </ul>
  <h2>Services you connect yourself</h2>
  <p>These services already hold your files. TAVONEL contacts one only after someone in your workspace connects it, and disconnecting stops it. You choose the files and folders. TAVONEL asks for read-only access and never changes anything in your account.</p>
  <div className="processor-list">{CONNECTED.map(([name,provider]) => <article key={name}><h3>{name}</h3><p><b>Provider:</b> {provider}</p><p><b>What it receives from TAVONEL:</b> Requests for the files, folders and sharing settings you chose, made with the access you granted</p><p><b>Region:</b> Wherever your account with {provider} keeps your files</p></article>)}</div>
  <p>An AI assistant you connect to TAVONEL&apos;s MCP server receives the results it asks for under your sign-in. Where a source has a stored display name, those results include it, and the assistant may pass it to its model provider. Your own agreement with that assistant&apos;s provider covers what happens next.</p>
  <h2>Change notice</h2><p><b>The rule going forward.</b> Material processor changes are recorded here before they apply to live customer processing, and a sub-processor addition or replacement is notified 30 days in advance with a right to object.</p><p><b>A past entry that did not meet it.</b> The OpenGateway listing dated 2026-12-23 was published after calls had already been made on 14 and 15 December 2026. It is a late record of what happened, not an advance notice, and it stays in the history below. Contact <a href="mailto:privacy@tavonel.com">privacy@tavonel.com</a> for a data-processing review.</p>
  {/*
    The change record, kept on the page rather than in a commit message. The Google Cloud row is
    a disclosure of processing that was already happening and was attributed to the wrong
    provider; it is not a new sub-processor beginning to process, which is what the 30 days runs
    against. Saying which of the two it is, is the point of the entry.
  */}
  <h2>What has changed</h2><p><b>2027-01-03.</b> DeepInfra is described as a planned, optional reranking provider. It is not active, is not a subprocessor today and receives no data. No provider was added or removed, and no data flow changed.</p><p><b>2027-01-02.</b> This page said every source is rasterized. MD, TXT, CSV and JSON files are not: they are scanned and checked as text, are not sent to OCR, and the page now states the two routes separately. The Supabase row also names the optional source display name an upload can send. No provider was added or removed.</p><p><b>2027-01-01 (late record, published after processing began).</b> The search models that embed and rerank document passages and questions are listed under Cloudflare (Workers AI). This page still named RunPod for them after they moved: our deployment record dates the move to 12 December 2026. Cloudflare was already listed for storage and content disarm, and passages and questions are newly listed for it. RunPod remains for fallback OCR.</p><p><b>2026-12-27.</b> The change notice now separates the rule going forward from the OpenGateway entry that was published late, and that entry is labelled as a late record. No provider was added or removed, and no data flow changed.</p><p><b>2026-12-26.</b> Two tables are added: the OCR routes, and what is confirmed about each model provider&apos;s training terms. The training statements on other pages now say they cover TAVONEL&apos;s own use. No provider was added or removed, and no data flow changed.</p><p><b>2026-12-24.</b> The Mistral AI paragraph now states that the account setting allowing API calls to be used for model training was switched off when checked on 18 December 2026. No provider was added or removed, and no data flow changed.</p><p><b>2026-12-23.</b> Anthropic is listed ahead of optional page-image reading for Ask answers. It is off by default and processes nothing today: the current code can only record which pages would qualify, and renders and sends no image. The routing being evaluated picks pages where the text alone may miss something, such as diagrams, charts, checkboxes, signatures or handwriting, and also questions not written in the Latin alphabet. It is a new processor, and the 30-day notice above applies before it is turned on for customer data. No provider was removed.</p><p><b>2026-12-23.</b> OpenGateway is being withdrawn: the page-type classification is being moved to Mistral AI, an existing processor, and stays switched off until TAVONEL turns it on. An earlier reader image can still send to OpenGateway until it is replaced.</p><p><b>2026-12-23 (late record, published after processing began).</b> OpenGateway is listed for an optional pilot evaluation in shadow mode, limited to allow-listed evaluation workspaces. It is a new processor and receives images of pages of the sanitized PDF. This entry was not published before the processing began: our records show calls to OpenGateway on 14 and 15 December 2026. No provider was removed.</p><p><b>2026-12-21.</b> Zero Data Retention is active on TAVONEL&apos;s Mistral account, and the worker now sends the sanitized PDF to Mistral&apos;s /v1/ocr endpoint inside the request, as a Base64 document. It no longer uploads the file to Mistral&apos;s /v1/files endpoint or deletes it afterwards. The sentence that said the delete call carried no ZDR assurance is replaced. No provider was added or removed, and the data Mistral receives is the same sanitized PDF. Mistral still fixes no region.</p><p><b>2026-12-10.</b> Microsoft is listed for Microsoft Clarity, the optional session-replay analytics a visitor turns on with the same choice that loads Google Analytics. It is a new processor, and what it receives is public-page interaction data: form field contents are masked in every mode, its advertising storage is denied so nothing reaches Microsoft Advertising, and no account, document or workspace data is sent. The 30 days in the change notice above runs against processing of customer data; this processor receives none of it, and the tag is behind the visitor&apos;s analytics choice, so a reader who declines is not covered by it. No provider was removed.</p><p><b>2026-12-10.</b> Sentry is listed for server-side error reporting. It is not switched on in any deployment yet, so it processes nothing today; it will not receive data until it is enabled, and the 30-day notice above applies before that happens. When enabled it receives error details only, with request headers, cookies, query strings and bodies removed.</p><p><b>2026-12-09.</b> Mistral AI is listed for OCR. The worker that reads the sanitized PDF can send it to Mistral&apos;s OCR API instead of the RunPod GPU reader; no provider was removed, and the RunPod row still covers that reader and the search models. The page states what Mistral&apos;s terms allow the account to opt out of.</p><p><b>2026-11-27.</b> RunPod&apos;s row now names the search models it runs beside OCR, and the passages and questions they receive. No provider was added. Google Drive, Dropbox and Microsoft OneDrive and SharePoint are listed under services you connect yourself.</p><p><b>2026-09-16.</b> Google Cloud is listed as its own row. The content-disarm service has always run there — a Cloudflare worker orchestrates it, and the PDFium and ClamAV sanitizer is on Google Cloud Run in Seoul — and this page attributed the whole of it to Cloudflare, which understated what Google Cloud receives. No processing changed and no new provider was added. The disclosure was corrected. Processing regions were narrowed from &ldquo;global infrastructure&rdquo; to the region each service is configured for, or to a statement that none is pinned. Vercel&apos;s purpose gained the cookieless website analytics the privacy notice already described.</p>
</PolicyLayout>; }
