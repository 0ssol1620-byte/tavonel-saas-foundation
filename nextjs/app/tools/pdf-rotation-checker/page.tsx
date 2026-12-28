import type { Metadata } from "next";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";
import PdfRotationChecker from "@/components/tools/pdf-rotation-checker";
import s from "@/components/tools/pdf-rotation-checker.module.css";
import V34Page from "@/components/v34/shell/v34-page";
import { ButtonLink } from "@/components/v34/ui/button-link";
import { Hero } from "@/components/v34/ui/hero";
import { Section } from "@/components/v34/ui/section";
import { COMPILE_MAX_DOCUMENTS } from "@/lib/compile-limits";
import { pageMetadata } from "@/lib/page-seo";
import { TRIAL_ALLOWANCE } from "@/lib/site-navigation";
import { routeViewport } from "@/lib/v34/route-metadata";

export const viewport = routeViewport("/compare");

export const metadata: Metadata = pageMetadata({
  title: "PDF Rotation Checker: Find Rotated Pages Free — TAVONEL",
  description: "Find rotated and landscape pages in a PDF before OCR or RAG reads it. Runs locally in your browser, with a JSON report to keep.",
  canonical: "/tools/pdf-rotation-checker",
});

export default function Page() {
  return (
    <V34Page path="/tools/pdf-rotation-checker" surface="deep" deep>
      <BreadcrumbJsonLd trail={[{ name: "PDF rotation checker", path: "/tools/pdf-rotation-checker" }]} />
      <Hero
        variant="sub"
        surface="deep"
        dense
        eyebrow="Free tool"
        title="PDF rotation checker"
        lead="Runs locally in your browser. Your PDF never leaves your device."
      />

      <Section surface="deep">
        <PdfRotationChecker />
      </Section>

      <Section surface="deep" title="What it checks, and what it cannot see">
        <p className={s.text}>
          Every page&apos;s <code>/Rotate</code> value and page box. A page with a non-zero rotation or a landscape shape is
          listed, because an OCR or retrieval pipeline that ignores either can read lines out of order or point a citation at
          the wrong region.
        </p>
        <p className={s.text}>
          It does not look at what is drawn on the page. A drawing or a scan turned sideways inside an upright page declares
          nothing, so it is not flagged. A flagged page is one to test in your pipeline, not proof that it fails.
        </p>
      </Section>

      <Section surface="deep" title="Need citations that survive rotated drawings?">
        <ButtonLink href="/login?start=free" tone="onDark">Try Tavonel free — 50 pages</ButtonLink>
        <p className={s.note}>
          Free for {TRIAL_ALLOWANCE.days} days with a Google account: up to {TRIAL_ALLOWANCE.files} files and{" "}
          {TRIAL_ALLOWANCE.pages} standard pages, {COMPILE_MAX_DOCUMENTS} files per compile.
        </p>
      </Section>
    </V34Page>
  );
}
