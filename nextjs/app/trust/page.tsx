





import "@/app/tavonel-public.css";
import "@/app/tavonel-trust.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import type { Metadata } from "next";
import { routeViewport } from "@/lib/v34/route-metadata";
import Link from "next/link";
import type { Route } from "next";
import PolicyJumpIndex, { IndexedPolicyBody } from "@/components/policy-jump-index";
import { PublicSitePage } from "@/components/public-site-chrome";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";
import { TrustDisclosures } from "@/components/trust-disclosures";
import TrustProvisions from "@/components/trust-provisions";
import { RETENTION_SCOPE_CLAIM } from "@/lib/security-claims";
import processingTerms from "@/public/policy/processing-terms-2026-09-30.json";

export const viewport = routeViewport("/trust");

export const metadata: Metadata = {
  alternates: { canonical: "/trust" },
  openGraph: { url: "/trust", type: "website", siteName: "TAVONEL" },
  title: "Trust Center: policies, processors and contacts — TAVONEL",
  description:
    "Public policies, processors, legal terms and security contacts for evaluating how TAVONEL handles documents. Deeper review material comes on request.",
};

/*
  The processing addendum a workspace owner accepts with the self-service terms is the document
  this page links. The 2026-09-23 draft DPA is still served at its address, so where it is linked
  it carries the label that says what it is now: archived, and replaced for a workspace that
  accepts the 2026-09-30 version.
*/
const ADDENDUM_URL = processingTerms.processing.path;
const ADDENDUM_LABEL = `Version ${processingTerms.version}, accepted by a workspace owner together with the self-service terms`;
const ARCHIVED_DPA_URL = "/policy/TAVONEL_DPA_v2_2026-09-23.md";
const ARCHIVED_DPA_LABEL =
  "Archived draft v2 (2026-09-23) — replaced by the 2026-09-30 processing addendum for a workspace that accepts it, and kept as the template for negotiating a separately executed Enterprise agreement. It is not a signed agreement.";

/*
  The sections on this page are partly rendered by child components (`TrustDisclosures`,
  `TrustProvisions`), whose `h2`s the jump-index tree walk cannot see. So the page names them
  here, with the ids the headings render, and `PolicyJumpIndex` draws the same three-entry index
  every other long policy page gets.
*/
const JUMP_ENTRIES = [
  { id: "the-pages", text: "The pages" },
  { id: "public-trust-resources", text: "Public trust resources" },
  { id: "trust-provisions-title", text: "What is in place, what is coming, and what is absent" },
] as const;

const DESTINATIONS: Array<[string, string, Route]> = [
  ["Security", "The customer-facing safeguards for document intake, workspace access, evidence, activation, retention, and deletion.", "/security" as Route],
  ["Privacy notice", "What is collected, why it is processed, where it is stored, which processing happens outside Korea, and how to ask for access, export or deletion.", "/privacy" as Route],
  ["Subprocessors", "Every third-party service permitted to process account, document, billing or inquiry data, with the purpose and the data class for each one.", "/subprocessors" as Route],
  ["Service status", "Public availability and incident notices for the service.", "/status" as Route],
  ["Terms", "The self-service terms a workspace owner accepts, and the service operator.", "/terms" as Route],
  ["Security contact", "security@tavonel.com for a vulnerability, privacy@tavonel.com for a data request, and the inquiry form for a security review.", "/contact" as Route],
];

/*
  The document map: the same destinations, grouped by what a reader came for. The addendum is a served
  file and keeps its version label inside its own tile, so it is written out in the second group.
*/
const destination = (title: string) => {
  const [, body, href] = DESTINATIONS.find(([name]) => name === title)!;
  return (
    <Link className="tile trust-link" key={title} href={href}>
      <h3>{title}</h3>
      <p>{body}</p>
    </Link>
  );
};

export default function TrustCenterPage() {
  return (
    <PublicSitePage template="T5" path="/trust">
      <BreadcrumbJsonLd trail={[{ name: "Trust Center", path: "/trust" }]} />
      <section className="scene doc policy-page">
        <div className="shell">
          <div className="body policy-copy"><IndexedPolicyBody>
            <div className="stack">
              {/*
                BA-150 put the page's subject in the heading, which is what a procurement reader
                scanning for it is looking for. BA-176 was about the `<br/>` that fused
                "publishabout" in the accessible name; BQ-097 removed the break entirely.

                BQ-112. "Everything we publish" opened on a completeness claim and then spent the
                page qualifying it -- including a section called "What is not published yet". A
                heading that has to be withdrawn three screens later is not a heading, and
                completeness was never the page's argument: its job is to be the one address
                where the handling answers are, which is what it says now.
              */}
              <h1 className="document-title">What we publish about handling your documents.</h1>
              {/* G2-040 / G2-041: one jump index for long documents, from the shared component. */}
              <PolicyJumpIndex entries={JUMP_ENTRIES} />
            </div>
            <div className="stack">
              {/*
                BA-164 and BA-150. Two things were wrong with this sentence and both were counting.

                "The same thirteen things every time" states a universal thirteen-item security
                review that does not exist -- the thirteen is §45's internal list, so the sentence
                asserted an unverifiable fact as given and leaked the shape of an internal spec.
                And building the lede out of "twelve... one... two more" made the reader do
                arithmetic to find out what is published, with the bold weight landing on the two
                absences.

                So the count is gone from the copy, and what remains is checkable against the page
                itself: the rows below, and the two that are named as unpublished. The absences are
                still here, in the same paragraph, unbolded and after what is provided.
                `lib/trust-page-answers.test.ts` holds this page and /pricing to the same two
                absences instead of to a shared number.
              */}
              <p className="lede">
                Start with the maintained public policies, processor record, legal terms, and
                reporting contacts below. Deployment-specific architecture, control evidence,
                assurance scope, and questionnaire responses are provided through a qualified
                review. The self-service terms and processing addendum are published as versioned documents,
                identified by the same hash an acceptance receipt records.
              </p>
              <p>{RETENTION_SCOPE_CLAIM}</p>
              <p className="fine">
                Which OCR route receives your document, and what is confirmed about each model provider&rsquo;s
                retention and training terms, is tabled on{" "}
                <Link href={"/subprocessors#ocr-routes" as Route}>Subprocessors</Link>.
              </p>
              {/*
                B04. Five hubs -- this one, Evidence, Benchmarks, Reproducibility, Research --
                answer five different questions, and were reachable from one another with nothing
                saying which was which, so a reader looking for one of the five read parts of
                three. Each now opens with the same shaped line: what this page answers, and which
                page answers the next thing.
              */}
              <p className="fine">
                <b>This page answers one question:</b> what is published about security and
                document handling, and where to request a qualified review. How a citation stays bound to its source is
                on <Link href={"/evidence" as Route}>Evidence</Link>. What a result has to carry
                before it is published as a number is on <Link href={"/benchmarks" as Route}>Benchmarks</Link>.
                The frozen fixtures you can rerun are on <Link href={"/reproducibility" as Route}>Reproducibility</Link>.
                Our research and its measured results are on <Link href={"/research" as Route}>Research</Link>.
              </p>

              {/*
                BA-072, from the copy-sources-trustcase lane. CROSS-LANE -> copy-commerce-legal:
                this paragraph is the one edit that lane's /trust needs, and it is two lines.

                The same sentence -- ending on "no customer has given it" -- was printed on
                /benchmarks, /evidence and /reproducibility, so three pages volunteered to a
                reader who had not asked, and to no legal requirement, that we have no customers;
                /reproducibility ended its hero paragraph on it. Removing it from three pages and
                adding it nowhere would lose a policy worth publishing, so it lives here once,
                written as the policy it is, with no count of who has met it.

                `trust-page-answers.test.ts` holds it to this one home in both directions: it
                fails if this paragraph goes, and it fails if any of the three gets it back.
              */}
              <p className="fine">
                Customer names, figures and logos appear on this site only with that
                customer&rsquo;s written sign-off on the exact wording.
              </p>

              {/*
                The whole tile is the link, not the heading inside it.

                `a { color: inherit; text-decoration: none }` is global here, so a link wrapped
                around a heading in a tile renders as prose -- on an index whose entire job is to
                be seven destinations, that is the defect. Making the tile the anchor also gives a
                phone a target the size of the card rather than the size of two words.
              */}
              <h2 id="the-pages">The pages</h2>
              <div className="trust-map">
                <div className="trust-map-group" role="group" aria-labelledby="trust-map-handling">
                  <p className="trust-map-label" id="trust-map-handling">Document handling</p>
                  <div className="tiles">
                    {destination("Security")}
                    {destination("Privacy notice")}
                    {destination("Subprocessors")}
                  </div>
                </div>
                <div className="trust-map-group" role="group" aria-labelledby="trust-map-terms">
                  <p className="trust-map-label" id="trust-map-terms">Terms</p>
                  <div className="tiles">
                    {destination("Terms")}
                    {/*
                      A plain anchor, not a `Link`: the addendum is a served file rather than a route,
                      so typed routing does not apply and a client-side navigation would be wrong.

                      The label travels with the link, so a reader knows which version this is and how
                      it becomes binding; the archived draft keeps its own label the same way.
                      `lib/trust-page-answers.test.ts` fails if either pair is separated.
                    */}
                    <a className="tile trust-link" key="processing-addendum" href={ADDENDUM_URL}>
                      <h3>Processing addendum</h3>
                      <p>{ADDENDUM_LABEL}. It states the breach-notification and sub-processor change commitments, the verified-request deletion right, the configured deletion periods, and the qualifications that apply to legal retention duties and provider backups.</p>
                    </a>
                  </div>
                </div>
                <div className="trust-map-group" role="group" aria-labelledby="trust-map-contact">
                  <p className="trust-map-label" id="trust-map-contact">Contact and status</p>
                  <div className="tiles">
                    {destination("Security contact")}
                    <a className="tile trust-link" key="security.txt" href="/.well-known/security.txt">
                      <h3>security.txt</h3>
                      <p>The machine-readable disclosure record: reporting address, expiry, canonical URL and preferred languages, at the well-known path.</p>
                    </a>
                    {destination("Service status")}
                  </div>
                </div>
              </div>
              <p className="fine">
                <a href={ARCHIVED_DPA_URL}>Earlier data processing agreement</a>: {ARCHIVED_DPA_LABEL}
              </p>

              <TrustDisclosures headingId="public-trust-resources" />

              {/*
                Gap #6, 2026-09-22. The disclosure list above says where a record is published;
                it does not say what a reviewer gets. The table does, in three states, from
                `content/trust/provisions.ts` -- the same rows /security and /enterprise render.
              */}
              <TrustProvisions id="trust-provisions" />

              {/*
                BA-173. The first sentence answered an accusation nobody made ("nothing here is a
                summary of a document you cannot read") in 11px mono at the foot of the page, which
                is the tone `public-copy-purge.test.ts` exists to remove. What is left is the
                maintenance rule, which is a fact a reviewer can use.
              */}
              <p className="fine">
                Each row points at the page that makes the statement, and that page is where the
                wording is maintained.
              </p>

              <div className="actions">
                <Link className="btn" href={"/security" as Route}>Start with the data path</Link>
                <Link className="btn ghost" href={"/contact" as Route}>Ask a security review question</Link>
              </div>
            </div>
          </IndexedPolicyBody></div>
        </div>
      </section>
    </PublicSitePage>
  );
}
