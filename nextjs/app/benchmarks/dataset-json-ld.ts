import { RESULT_BOARDS } from "@/lib/e2e-results";
import { LME_MISSES_HREF } from "@/lib/v34/home-benchmarks";

const ORIGIN = "https://tavonel.com";

/*
  The result rows of our own runs, as the page prints them. The one file the site serves is named as
  the distribution. No licence and no publication date are stated, because none has been set.
*/
export function benchmarksDataset() {
  return {
    "@context": "https://schema.org",
    "@type": "Dataset",
    name: "TAVONEL C-1 benchmark results",
    description:
      "Scores from TAVONEL's own internal runs on public and internal benchmarks, each with its count, grader and conditions. Not qualified results and not a ranking; only the LongMemEval-S misses are downloadable.",
    url: `${ORIGIN}/benchmarks`,
    creator: { "@id": `${ORIGIN}/#organization` },
    variableMeasured: RESULT_BOARDS.flatMap((board) =>
      board.groups.flatMap((group) => group.rows)
        .filter((row) => row.ours && !row.secondary)
        .map((row) => ({
          "@type": "PropertyValue",
          name: `${board.title}: ${row.name}`,
          value: row.value,
          unitText: "percent",
          description: `${row.passed}/${row.total}. ${row.detail}`,
        }))),
    distribution: {
      "@type": "DataDownload",
      name: "LongMemEval-S misses",
      encodingFormat: "application/json",
      contentUrl: `${ORIGIN}${LME_MISSES_HREF}`,
    },
  };
}
