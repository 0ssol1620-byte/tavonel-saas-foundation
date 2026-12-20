import type { Metadata } from "next";

/*
  The head every route-level 404 carries.

  A `notFound()` thrown from a page.tsx renders `app/not-found.tsx`, but that file's `metadata`
  export does not answer for a route segment that owns a page -- the segment does. A segment
  that declares none inherits the root layout instead, which serves the homepage's title,
  description, share card and `canonical: "/"` with a 404 status. The values here match
  `app/not-found.tsx`, except for the explicit `robots`: `app/not-found.tsx` leaves robots to
  Next's automatic noindex (declaring it there produced two robots tags), while a segment page
  that calls `notFound()` carries this object and must say noindex itself.

  `canonical: null` removes the tag rather than pointing a dead address at a live one. Two 404s
  on one site that disagree about what a 404 is called is the same defect in a smaller font.
*/
export const NOT_FOUND_METADATA: Metadata = {
  title: "Not found — TAVONEL",
  description:
    "There is nothing at this address. The link may be out of date, or the page may never have existed — here is the way back into the site.",
  alternates: { canonical: null },
  robots: { index: false, follow: true },
  openGraph: {
    title: "Not found — TAVONEL",
    description: "There is nothing at this address.",
    type: "website",
  },
};
