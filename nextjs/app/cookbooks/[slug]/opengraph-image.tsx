import { notFound } from "next/navigation";
import { COOKBOOK_SLUGS, findCookbook, orderedSections } from "@/lib/cookbook-content";
import { contentType, ogAlt, renderOgCard, size } from "@/lib/og-card";

export { contentType, size };

/*
  One card per cookbook, from the record the page renders. The list at `/cookbooks` has had
  its own card since EN-0; the six details declared their own `openGraph` object, which
  replaces the inherited one, and no metadata file sat in this segment to put an image back --
  so every detail unfurled as a bare line of text while the index unfurled with a card.

  The static list is the same one the page's `generateStaticParams` reads, from the same
  module, so a seventh cookbook gets a card by existing and the cards prerender with the
  pages. The summary is the first sentence of the record's outcome -- the same derivation the
  index card prints -- never a sentence written for the share card. `generateImageMetadata`
  gives each record its own alt, from the same title the card renders.
*/
export function generateStaticParams() {
  return COOKBOOK_SLUGS.map((slug) => ({ slug, __metadata_id__: slug }));
}

function cardFor(slug: string) {
  const record = findCookbook(slug);
  if (!record) return null;
  const outcome = orderedSections(record).find((section) => section.key === "outcome");
  if (!outcome || outcome.status !== "ready") return null;
  const end = outcome.body.indexOf(". ");
  const summary = end === -1 ? outcome.body : outcome.body.slice(0, end + 1);
  return { record, summary };
}

export function generateImageMetadata({ params }: { params: { slug: string } }) {
  const card = cardFor(params.slug);
  if (!card) return [];
  return [{ id: card.record.slug, alt: ogAlt(card.record.title), size, contentType }];
}

export default async function OpengraphImage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const card = cardFor(slug);
  // The page answers 404 for an unknown slug; a card for a page that does not exist is a
  // preview of nothing.
  if (!card) notFound();
  return renderOgCard(card.record.title, card.summary);
}
