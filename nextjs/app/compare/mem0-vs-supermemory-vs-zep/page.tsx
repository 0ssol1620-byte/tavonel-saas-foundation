import type { Metadata } from "next";
import AnswerPage from "@/components/v34/answer/answer-page";
import V34Page from "@/components/v34/shell/v34-page";
import { MEMORY_COMPARISON } from "@/lib/answer-pages";
import { pageMetadata } from "@/lib/page-seo";
import { routeViewport } from "@/lib/v34/route-metadata";

export const viewport = routeViewport("/compare");

export const metadata: Metadata = pageMetadata({
  title: "Mem0 vs Supermemory vs Zep on LongMemEval-S — TAVONEL",
  description: "Published LongMemEval-S figures for Mem0, Supermemory and Zep, each with its reader, judge and source. They are not a ranking.",
  canonical: "/compare/mem0-vs-supermemory-vs-zep",
});

export default function Page() {
  return (
    <V34Page path="/compare/mem0-vs-supermemory-vs-zep" surface="deep" deep>
      <AnswerPage content={MEMORY_COMPARISON} />
    </V34Page>
  );
}
