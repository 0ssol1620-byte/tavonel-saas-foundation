





import "@/app/tavonel-public.css";
import "@/app/tavonel-stories.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import type { Metadata } from "next";
import { routeViewport } from "@/lib/v34/route-metadata";
import Link from "next/link";
import type { Route } from "next";
import { PublicSitePage } from "@/components/public-site-chrome";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";

export const viewport = routeViewport("/research/notes");

export const metadata: Metadata = {
  alternates: { canonical: "/research/notes" },
  openGraph: { url: "/research/notes", type: "website", siteName: "TAVONEL" },
  title: "Research notes: how we evaluate compilation — TAVONEL",
  description:
    "How TAVONEL qualifies benchmark results, what each result must carry, and how to verify the public reproducibility sample yourself.",
};

export default function ResearchNotesPage() {
  return (
    <PublicSitePage template="T5" path="/research/notes">
      <BreadcrumbJsonLd trail={[{ name: "Research", path: "/research" }, { name: "Research notes", path: "/research/notes" }]} />
      <section className="scene doc">
        <div className="shell">
          <div className="body">
            <div className="stack">
              <h1 className="document-title">How we evaluate knowledge compilation.</h1>
            </div>
            <div className="stack">
              <p className="lede">
                Start with the benchmark protocol for the metrics we use and the evidence a
                result must carry. The reproducibility sample shows how to verify the inputs
                and output of a public run.
              </p>

              <h2>What a benchmark result must carry</h2>
              <p>
                Each result names the population it was measured over and records the frozen
                configuration, scoring method and failures. Comparative work also requires a
                reproduced baseline under the same conditions.
              </p>

              <div className="actions">
                <Link className="btn" href={"/benchmarks" as Route}>See the benchmark protocol</Link>
                <Link className="btn ghost" href={"/reproducibility" as Route}>Rerun a published sample</Link>
                <Link className="btn ghost" href={"/pricing" as Route}>Understand what it costs</Link>
              </div>

              <p className="fine">
                <b>Also in the trust case:</b>{" "}
                <Link href={"/evidence" as Route}>Evidence</Link> ·{" "}
                <Link href={"/research" as Route}>Research</Link> ·{" "}
                <Link href={"/trust" as Route}>Trust</Link>
              </p>
            </div>
          </div>
        </div>
      </section>
    </PublicSitePage>
  );
}
