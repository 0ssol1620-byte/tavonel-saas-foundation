import type { Metadata } from "next";
import AnswerPage from "@/components/v34/answer/answer-page";
import V34Page from "@/components/v34/shell/v34-page";
import { NOTEBOOKLM_COMPARISON } from "@/lib/answer-pages";
import { pageMetadata } from "@/lib/page-seo";
import { routeViewport } from "@/lib/v34/route-metadata";

export const viewport = routeViewport("/compare");

export const metadata: Metadata = pageMetadata({
  title: "NotebookLM vs Tavonel: Notebook or Compiled World — TAVONEL",
  description: "Personal notebook or programmable compiled World: NotebookLM and Tavonel compared on API, MCP, PDF citations and source limits.",
  canonical: "/compare/tavonel-vs-notebooklm",
});

export default function Page() {
  return (
    <V34Page path="/compare/tavonel-vs-notebooklm" surface="deep" deep>
      <AnswerPage content={NOTEBOOKLM_COMPARISON} />
    </V34Page>
  );
}
