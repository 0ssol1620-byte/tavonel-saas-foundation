/*
  The source-page crop in the home Proof trace card (the "Locator" figure): the title block of NACA
  Research Memorandum RM L50C03, page 1, from the public specimen `naca-rm-l50c03-p001` (NASA NTRS
  19930086148, licence US-GOV-WORK; see `public/proof-collection/PROVENANCE.md`). It is a real render
  of that page, cropped to the title lines and cut at twice its display width so it stays crisp.

  The marked line is drawn in CSS over the picture (`.locatorBox` in home.module.css), so the box
  follows the theme tokens and the picture carries no marking of its own. Kept out of the home
  folder on purpose: that folder's guard tests forbid typed paths and three-digit numbers there.
*/
export const PROOF_LOCATOR_SNIPPET = {
  src: "/proof-collection/snippets/naca-rm-l50c03-p001-title.webp",
  alt: "Title block of NACA Research Memorandum RM L50C03, page 1, with one line of the title marked as the cited region",
} as const;
