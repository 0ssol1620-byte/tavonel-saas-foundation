import type { Metadata } from "next";
import AnswerPage from "@/components/v34/answer/answer-page";
import V34Page from "@/components/v34/shell/v34-page";
import { BUILT_IN_UPLOADS } from "@/lib/answer-pages";
import { pageMetadata } from "@/lib/page-seo";
import { routeViewport } from "@/lib/v34/route-metadata";

export const viewport = routeViewport("/compare");

export const metadata: Metadata = pageMetadata({
  title: "Claude Projects vs OpenAI File Search vs Tavonel — TAVONEL",
  description: "When built-in uploads stop working: file limits, citations and version changes in Claude Projects, OpenAI file search and Tavonel.",
  canonical: "/compare/tavonel-vs-claude-projects-openai-file-search",
});

export default function Page() {
  return (
    <V34Page path="/compare/tavonel-vs-claude-projects-openai-file-search" surface="deep" deep>
      <AnswerPage content={BUILT_IN_UPLOADS} />
    </V34Page>
  );
}
