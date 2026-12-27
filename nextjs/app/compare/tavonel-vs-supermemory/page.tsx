import type { Metadata } from "next";
import AnswerPage from "@/components/v34/answer/answer-page";
import V34Page from "@/components/v34/shell/v34-page";
import { TAVONEL_VS_SUPERMEMORY } from "@/lib/answer-pages";
import { pageMetadata } from "@/lib/page-seo";
import { routeViewport } from "@/lib/v34/route-metadata";

export const viewport = routeViewport("/compare");

export const metadata: Metadata = pageMetadata({
  title: "Supermemory alternative for documents: Tavonel — TAVONEL",
  description: "Supermemory is a memory API for agents. Tavonel compiles PDFs into a versioned World with page-level evidence. Compared, including what we have not shown.",
  canonical: "/compare/tavonel-vs-supermemory",
});

export default function Page() {
  return (
    <V34Page path="/compare/tavonel-vs-supermemory" surface="deep" deep>
      <AnswerPage content={TAVONEL_VS_SUPERMEMORY} />
    </V34Page>
  );
}
