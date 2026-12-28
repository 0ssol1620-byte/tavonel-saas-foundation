import type { Metadata } from "next";
import AnswerPage from "@/components/v34/answer/answer-page";
import OntologyDiagram from "@/components/v34/answer/ontology-diagram";
import V34Page from "@/components/v34/shell/v34-page";
import { AI_ONTOLOGY } from "@/lib/answer-pages";
import { ONTOLOGY_ARTICLE } from "@/lib/guide-article";
import { pageMetadata } from "@/lib/page-seo";
import { routeViewport } from "@/lib/v34/route-metadata";

export const viewport = routeViewport("/guide");

export const metadata: Metadata = pageMetadata({
  title: "What is an AI ontology? Vs knowledge graph and RAG — TAVONEL",
  description: "AI ontology in plain words: ontology RAG, knowledge graph vs ontology for LLMs, typed ontology MCP tools, and what we have not shown.",
  canonical: "/guide/what-is-an-ai-ontology",
});

export default function Page() {
  return (
    <V34Page path="/guide/what-is-an-ai-ontology" surface="deep" deep>
      <AnswerPage content={AI_ONTOLOGY} figure={<OntologyDiagram />} article={ONTOLOGY_ARTICLE} />
    </V34Page>
  );
}
