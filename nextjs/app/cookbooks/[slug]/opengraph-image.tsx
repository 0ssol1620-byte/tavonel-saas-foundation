import { notFound } from "next/navigation";
import { COOKBOOK_SLUGS, findCookbook, orderedSections } from "@/lib/cookbook-content";
import { renderOgCard } from "@/lib/og-card";

export { alt, contentType, size } from "@/lib/og-card";

/*
  One card per cookbook, from the record the page renders. The list at `/cookbooks` has had
  its own card since EN-0; the six details declared their own `openGraph` object, which
  replaces the inherited one, and no metadata file sat in this segment to put an image back --
  so every detail unfurled as a bare line of text while the index unfurled with a card.

  The static list is the same one the page's `generateStaticParams` reads, from the same
  module, so a seventh cookbook gets a card by existing and the cards prerender with the
  pages. The summary is the first sentence of the record's outcome -- the same derivation the
  index card prints -- never a sentence written for the share card. `alt` stays the generic
  dynamic-segment one, as on `/docs/[section]` and `/solutions/[slug]`: a static export
  cannot read route params.
*/
export function generateStaticParams() {
  return COOKBOOK_SLUGS.map((slug) => ({ slug }));
}

export default async function OpengraphImage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const record = findCookbook(slug);
  // The page answers 404 for an unknown slug; a card for a page that does not exist would be a
  // preview of nothing.
  if (!record) notFound();
  const outcome = orderedSections(record).find((section) => section.key === "outcome");
  if (!outcome || outcome.status !== "ready") notFound();
  const end = outcome.body.indexOf(". ");
  const summary = end === -1 ? outcome.body : outcome.body.slice(0, end + 1);
  return renderOgCard(record.title, summary);
}
