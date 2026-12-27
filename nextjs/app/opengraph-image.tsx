/**
 * The link preview for `/`.
 *
 * BQ-008 / BQ-061. This file once drew its own card with a retired mark and a sentence that
 * appeared on no page. The card is now laid out by the shared renderer (`lib/og-card.tsx`), and
 * every figure on it is read from the record `/` prints it from, so the two cannot drift apart.
 *
 * S56. The abstract brand line gave way to a hook, two benchmark counts, the published misses and
 * the trial line, beside the frame of the running evidence view (TRUST-09 / VIS-51). The H1 and
 * `og:title` are unchanged. Counts are printed as counts, the multi-hop one as the sample it is,
 * and the condition line says the runs are not held-out.
 *
 * No chip about rotated drawings: `lib/hardest-cases.ts` publishes that the sideways patent sheet
 * is not yet answered through search and routing.
 */

import { ogAlt, renderEntryCard } from "@/lib/og-card";
import { TRIAL_ALLOWANCE } from "@/lib/site-navigation";
import { PROOF_STRIP } from "@/lib/v34/home-benchmarks";

export { contentType, size } from "@/lib/og-card";

const HEADLINE = ["Sources your AI", "can cite,", "page by page."] as const;

const tile = (id: (typeof PROOF_STRIP.tiles)[number]["id"]) => PROOF_STRIP.tiles.find((entry) => entry.id === id)!;
const memory = tile("memory");
const multihop = tile("multihop");

export const alt = ogAlt(`Tavonel C-1 — ${HEADLINE.join(" ")} ${memory.passed}/${memory.questions} LongMemEval-S`);

export default function OpengraphImage() {
  return renderEntryCard({
    headline: HEADLINE,
    proofs: [
      { figure: `${memory.passed}/${memory.questions}`, label: "LongMemEval-S" },
      { figure: `${multihop.passed}/${multihop.questions}`, label: "MultiHop-RAG sample" },
      { figure: `${memory.questions - memory.passed}`, label: "LongMemEval misses published" },
    ],
    condition: "gpt-4o judge · not held-out · tavonel.com/benchmarks",
    footer: `Free trial · ${TRIAL_ALLOWANCE.pages} pages · Works via Claude & Cursor MCP`,
  });
}
