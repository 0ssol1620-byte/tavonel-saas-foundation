import type { Metadata } from "next";
import AnswerPage from "@/components/v34/answer/answer-page";
import { CLAUDE_CITATIONS } from "@/lib/answer-pages";
import { pageMetadata } from "@/lib/page-seo";
import { routeViewport } from "@/lib/v34/route-metadata";

export const viewport = routeViewport("/guide");

export const metadata: Metadata = pageMetadata({
  title: "How to verify PDF citations in Claude — TAVONEL",
  description: "Check a Claude citation against the PDF: ask for the exact quote and page, open it, or read source version, page and region over MCP.",
  canonical: "/guide/verify-pdf-citations-in-claude",
});

export default function Page() {
  return <AnswerPage content={CLAUDE_CITATIONS} />;
}
