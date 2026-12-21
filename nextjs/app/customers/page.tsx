import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NOT_FOUND_METADATA } from "@/lib/not-found-metadata";

/*
  BQ-114. The 404 this route serves, with its own title.

  A `notFound()` page renders `app/not-found.tsx`, and that file's `metadata` export does not
  answer for a route segment that has a page of its own -- the segment does, and this one had
  none, so the document head came from the root layout. /customers served the homepage's title,
  description and share card with a 404 status: the tab read like the homepage, and a link to it
  unfurled as the homepage's pitch.

  The values live in `lib/not-found-metadata.ts` so every retired-URL stub carries the same
  head. `canonical: null` removes the tag rather than pointing a dead address at a live one.
*/
export const metadata: Metadata = NOT_FOUND_METADATA;

/** Intentionally unavailable. Kept only as a stable 404 for retired inbound URLs. */
export default function CustomersPage() {
  notFound();
}
