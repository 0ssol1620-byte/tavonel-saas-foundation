import type { Metadata } from "next";
import AnswerPage from "@/components/v34/answer/answer-page";
import V34Page from "@/components/v34/shell/v34-page";
import { TAVONEL_VS_MEM0 } from "@/lib/answer-pages";
import { pageMetadata } from "@/lib/page-seo";
import { routeViewport } from "@/lib/v34/route-metadata";

export const viewport = routeViewport("/compare");

export const metadata: Metadata = pageMetadata({
  title: "Mem0 alternative for documents: Tavonel vs Mem0 — TAVONEL",
  description: "Mem0 stores conversation memory. Tavonel compiles PDFs into a versioned World with page-level evidence. Compare LongMemEval-S scores and conditions.",
  canonical: "/compare/tavonel-vs-mem0",
});

export default function Page() {
  return (
    <V34Page path="/compare/tavonel-vs-mem0" surface="deep" deep>
      <AnswerPage content={TAVONEL_VS_MEM0} />
    </V34Page>
  );
}
