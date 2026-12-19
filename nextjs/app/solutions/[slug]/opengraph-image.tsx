import { notFound } from "next/navigation";
import { contentType, ogAlt, renderOgCard, size } from "@/lib/og-card";
import { SOLUTIONS, type SolutionSlug } from "./page";

export { contentType, size };

/* The five slugs from the record the page renders, so a sixth solution gets a card by existing. */
export function generateStaticParams() {
  return Object.keys(SOLUTIONS).map((slug) => ({ slug, __metadata_id__: slug }));
}

/*
  `generateImageMetadata` gives each solution its own `og:image:alt` from the record the card
  renders; a plain `alt` export cannot read route params, so all five shared one sentence before.
*/
export function generateImageMetadata({ params }: { params: { slug: string } }) {
  const solution = SOLUTIONS[params.slug as SolutionSlug];
  if (!solution) return [];
  return [{ id: params.slug, alt: ogAlt(solution.title), size, contentType }];
}

export default async function OpengraphImage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const solution = SOLUTIONS[slug as SolutionSlug];
  // The page answers 404 for an unknown slug; a card for a page that does not exist previews nothing.
  if (!solution) notFound();
  return renderOgCard(solution.title, solution.lede);
}
