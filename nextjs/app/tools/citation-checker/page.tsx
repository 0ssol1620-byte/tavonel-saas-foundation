import type { Metadata, Viewport } from "next";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";
import CitationChecker from "@/components/tools/citation-checker";
import s from "@/components/tools/citation-checker.module.css";
import V34Page from "@/components/v34/shell/v34-page";
import { ButtonLink } from "@/components/v34/ui/button-link";
import { primaryCallToAction } from "@/lib/commercial-state";
import { pageMetadata } from "@/lib/page-seo";
import { TRIAL_ALLOWANCE } from "@/lib/site-navigation";
import { DEEP_THEME_COLOR } from "@/lib/v34/route-metadata";

const PATH = "/tools/citation-checker";

export const viewport: Viewport = { colorScheme: "dark", themeColor: DEEP_THEME_COLOR };

export const metadata: Metadata = pageMetadata({
  title: "Free AI Citation Checker: Quotes and Numbers — TAVONEL",
  description: "Check an AI answer's quotes and numbers against your source text. Free, no sign-up, and it runs in your browser: your text never leaves your device.",
  canonical: "/tools/citation-checker",
});

export default function CitationCheckerPage() {
  const start = primaryCallToAction();
  return (
    <V34Page path={PATH} surface="deep" deep>
      <BreadcrumbJsonLd trail={[{ name: "Citation checker", path: PATH }]} />
      <div className={s.wrap}>
        <h1 className={s.title}>Free AI citation checker</h1>
        <p className={s.lead}>Paste the source and the AI answer. See which quotes and numbers are really in the source, which only nearly match and which are not there.</p>
        <CitationChecker />
        <section className={s.about} aria-labelledby="citation-limits">
          <h2 id="citation-limits" className={s.heading}>What this check can and cannot tell you</h2>
          <p className={s.text}>
            <strong>Exact</strong> means the quoted text or the whole sentence is in your source word for word, with its figures. <strong>Partial</strong> means the figures or much of the wording are there, but something differs: phrasing, rounding, units or a label. <strong>Not found</strong> means a figure or quote is absent, or the sentence shares too little with the source, so it may be made up.
          </p>
          <p className={s.text}>
            Client-side literal/number matcher — not semantic entailment. A match does not prove the sentence is true, and a correct paraphrase can be reported as not found. Read the passage before you rely on it.
          </p>
          <p className={s.text}>
            It reads pasted text only. For page-level PDF/drawing citations, try Tavonel free — {TRIAL_ALLOWANCE.pages} pages. That product is a separate service that processes the files you upload.
          </p>
          <div className={s.cta}>
            <ButtonLink href={start.href} tone="secondary">{`Try Tavonel free — ${TRIAL_ALLOWANCE.pages} pages`}</ButtonLink>
            <ButtonLink href="/guide/verify-pdf-citations-in-claude" tone="secondary">How to verify PDF citations in Claude</ButtonLink>
          </div>
        </section>
      </div>
    </V34Page>
  );
}
