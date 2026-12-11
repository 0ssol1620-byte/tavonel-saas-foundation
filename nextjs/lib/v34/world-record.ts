import type { CorpusNode, WorldCorpus } from "./world-geometry";

/* One record as accessible text and a source link: what the /world inspector says about a selection. Not shipped to the home hero. */

function sentence(text: string): string {
  const t = text.trim();
  return t === "" ? "" : /[.!?]$/.test(t) ? t : `${t}.`;
}

export function incidentRelationCount(corpus: WorldCorpus, id: string): number {
  let n = 0;
  for (const edge of corpus.edges) if (edge.a === id || edge.b === id) n++;
  return n;
}

/** `null` unless the source URL is https, the only kind the inspector links to. */
export function recordSource(corpus: WorldCorpus, node: CorpusNode): { title: string; date: string; url: string; kind: string } | null {
  const s = corpus.sources[node.source];
  if (!s || !/^https:\/\//.test(s[2])) return null;
  return { title: s[0], date: s[1], url: s[2], kind: s[3] };
}

/** The title (the record label as a sentence) and the rest: what it is, how many relationships it has, where it comes from. */
export function describeParts(node: CorpusNode, corpus: WorldCorpus): { title: string; body: string } {
  const n = incidentRelationCount(corpus, node.id);
  const source = corpus.sources[node.source];
  return {
    title: sentence(node.label),
    body: [
      sentence(`${node.kind} record in ${node.domain}, status ${node.status}`),
      sentence(`${n.toLocaleString("en-US")} ${n === 1 ? "relationship" : "relationships"}`),
      source ? sentence(`Source: ${source[0]}, ${source[1]}`) : "",
      sentence(node.note),
    ]
      .filter(Boolean)
      .join(" "),
  };
}

/** One passage for a screen reader. */
export function describe(node: CorpusNode, corpus: WorldCorpus): string {
  const { title, body } = describeParts(node, corpus);
  return `${title} ${body}`;
}
