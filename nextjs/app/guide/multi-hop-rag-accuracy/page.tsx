import type { Metadata } from "next";
import AnswerPage from "@/components/v34/answer/answer-page";
import V34Page from "@/components/v34/shell/v34-page";
import { MULTIHOP_ACCURACY } from "@/lib/answer-pages";
import { pageMetadata } from "@/lib/page-seo";
import { routeViewport } from "@/lib/v34/route-metadata";

export const viewport = routeViewport("/guide");

export const metadata: Metadata = pageMetadata({
  title: "Multi-hop RAG accuracy: what one score hides — TAVONEL",
  description: "What moves a multi-hop RAG accuracy figure: retrieval, judge and setup. Our 200-question MultiHop-RAG sample, with every condition.",
  canonical: "/guide/multi-hop-rag-accuracy",
});

export default function Page() {
  return (
    <V34Page path="/guide/multi-hop-rag-accuracy" surface="deep" deep>
      <AnswerPage content={MULTIHOP_ACCURACY} />
    </V34Page>
  );
}
