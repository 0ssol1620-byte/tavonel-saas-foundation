import { notFound } from "next/navigation";
import { DOCS_SECTIONS } from "@/lib/docs-content";
import { contentType, ogAlt, renderOgCard, size } from "@/lib/og-card";

export { contentType, size };

/*
  One card per documentation section, from the section's own record.

  The static list is what makes these prerender with the pages rather than being rendered on the
  first share; it is the same list `generateStaticParams` on the page uses, read from the same
  module, so a new section gets a card by existing.

  `generateImageMetadata` is what gives each section its own `og:image:alt`: a plain `alt` export
  cannot see the route params, so every section shared one sentence. Next calls this with the
  concrete params, puts the returned alt on the image for that article, and routes the request to
  the same renderer below by `id`. The id is the slug and the image URL gains it as a segment.
*/
/*
  The same slugs the page's generateStaticParams reads, so each card prerenders with its page.
  `__metadata_id__` is the segment Next adds for a file that exports generateImageMetadata; it
  must equal the entry id returned below so the prerendered path is the one metadata points at.
*/
export function generateStaticParams() {
  return DOCS_SECTIONS.map((section) => ({ section: section.slug, __metadata_id__: section.slug }));
}

function sectionFor(section: string) {
  return DOCS_SECTIONS.find((candidate) => candidate.slug === section);
}

export function generateImageMetadata({ params }: { params: { section: string } }) {
  const record = sectionFor(params.section);
  if (!record) return [];
  return [{ id: record.slug, alt: ogAlt(`Documentation: ${record.preview?.title ?? record.title}`), size, contentType }];
}

export default async function OpengraphImage({ params }: { params: Promise<{ section: string }> }) {
  const { section } = await params;
  const record = sectionFor(section);
  // The page answers 404 for an unknown slug; a card for a page that does not exist would be a
  // preview of nothing.
  if (!record) notFound();
  return renderOgCard(record.preview?.title ?? record.title, record.preview?.description ?? record.summary);
}
