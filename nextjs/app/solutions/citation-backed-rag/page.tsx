import type { Metadata } from "next";
import AnswerPage from "@/components/v34/answer/answer-page";
import V34Page from "@/components/v34/shell/v34-page";
import { CITATION_RAG } from "@/lib/answer-pages";
import { pageMetadata } from "@/lib/page-seo";
import { routeViewport } from "@/lib/v34/route-metadata";

export const viewport = routeViewport("/solutions/citation-backed-rag");

export const metadata: Metadata = pageMetadata({
  title: "Citation-backed RAG with page and region evidence — TAVONEL",
  description: "Answers that point to a source version, page and region you can open, compiled from your documents and read over MCP or HTTP.",
  canonical: "/solutions/citation-backed-rag",
});

export default function Page() {
  return (
    <V34Page path="/solutions/citation-backed-rag" surface="deep" deep>
      <AnswerPage content={CITATION_RAG} />
    </V34Page>
  );
}
