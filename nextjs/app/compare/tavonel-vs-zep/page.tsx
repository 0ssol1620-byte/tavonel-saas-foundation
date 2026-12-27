import type { Metadata } from "next";
import AnswerPage from "@/components/v34/answer/answer-page";
import V34Page from "@/components/v34/shell/v34-page";
import { TAVONEL_VS_ZEP } from "@/lib/answer-pages";
import { pageMetadata } from "@/lib/page-seo";
import { routeViewport } from "@/lib/v34/route-metadata";

export const viewport = routeViewport("/compare");

export const metadata: Metadata = pageMetadata({
  title: "Zep alternative for documents: Tavonel vs Zep — TAVONEL",
  description: "Zep and Graphiti track time-changing facts in a temporal knowledge graph. Tavonel versions document revisions with page evidence. Compare LongMemEval-S.",
  canonical: "/compare/tavonel-vs-zep",
});

export default function Page() {
  return (
    <V34Page path="/compare/tavonel-vs-zep" surface="deep" deep>
      <AnswerPage content={TAVONEL_VS_ZEP} />
    </V34Page>
  );
}
