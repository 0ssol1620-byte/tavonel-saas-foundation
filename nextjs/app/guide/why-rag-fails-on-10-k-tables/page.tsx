import type { Metadata } from "next";
import AnswerPage from "@/components/v34/answer/answer-page";
import V34Page from "@/components/v34/shell/v34-page";
import { TEN_K_TABLES } from "@/lib/answer-pages";
import { pageMetadata } from "@/lib/page-seo";
import { routeViewport } from "@/lib/v34/route-metadata";

export const viewport = routeViewport("/guide");

export const metadata: Metadata = pageMetadata({
  title: "Why RAG fails on 10-K tables: five failure modes — TAVONEL",
  description: "Where RAG loses 10-K figures: dropped units and signs, wrong page or year, split tables. What we measured on FinanceBench, with conditions.",
  canonical: "/guide/why-rag-fails-on-10-k-tables",
});

export default function Page() {
  return (
    <V34Page path="/guide/why-rag-fails-on-10-k-tables" surface="deep" deep>
      <AnswerPage content={TEN_K_TABLES} />
    </V34Page>
  );
}
