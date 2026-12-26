import "@/app/tavonel-public.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import Link from "next/link";
import type { Route } from "next";
import { HardestCases } from "@/components/benchmarks/hardest-cases";
import styles from "@/components/benchmarks/hardest-cases.module.css";
import { PublicSitePage } from "@/components/public-site-chrome";
import { pageMetadata } from "@/lib/page-seo";
import { routeViewport } from "@/lib/v34/route-metadata";

export const viewport = routeViewport("/benchmarks/cases");

export const metadata = pageMetadata({
  title: "Three hard benchmark cases, opened up — TAVONEL",
  description:
    "A changing head count, a balance-sheet figure and a patent drawing: where a shortcut breaks, what was recorded and what is still open.",
  canonical: "/benchmarks/cases",
  // Reachable at its URL and not indexed, like the other evidence records under /benchmarks.
  index: false,
});

export default function HardestCasesPage() {
  return (
    <PublicSitePage template="T5" path="/benchmarks/cases">
      <section className="scene doc">
        <div className="shell">
          {/* The title sits alone in its stack, which is what makes `.body` one column instead of title rail + text. */}
          <div className={`body ${styles.page}`}>
            <div className="stack">
              <h1 className="document-title">Three hard cases, opened up</h1>
            </div>
            <div className="stack">
              <p className="lede">
                A head count that changes, a balance-sheet figure and a patent drawing. Each card shows where a shortcut
                breaks and what was actually recorded, including what is still open.
              </p>
              <p className="fine">
                These cases were picked because they are hard. They are not a sample and they do not measure accuracy.
                None of them is a run of the hosted TAVONEL product.
              </p>
              <HardestCases />
              <p className="fine">
                <b>Related:</b> <Link href={"/benchmarks" as Route}>Benchmark protocol</Link> ·{" "}
                <Link href={"/evidence" as Route}>Evidence</Link>
              </p>
            </div>
          </div>
        </div>
      </section>
    </PublicSitePage>
  );
}
