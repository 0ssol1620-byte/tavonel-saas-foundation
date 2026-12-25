import type { Metadata } from "next";
import AnswerPage from "@/components/v34/answer/answer-page";
import V34Page from "@/components/v34/shell/v34-page";
import { PARSER_COMPARISON } from "@/lib/answer-pages";
import { pageMetadata } from "@/lib/page-seo";
import { routeViewport } from "@/lib/v34/route-metadata";

export const viewport = routeViewport("/compare");

export const metadata: Metadata = pageMetadata({
  title: "Reducto vs LlamaParse vs Tavonel: RealDoc-Bench — TAVONEL",
  description: "RealDoc-Bench figures for LlamaParse, Reducto and Tavonel, plus parser list prices per 1,000 pages, each with its conditions and source.",
  canonical: "/compare/reducto-vs-llamaparse-vs-tavonel",
});

export default function Page() {
  return (
    <V34Page path="/compare/reducto-vs-llamaparse-vs-tavonel" surface="deep" deep>
      <AnswerPage content={PARSER_COMPARISON} />
    </V34Page>
  );
}
