/*
  The source-page crop in the home Proof trace card (the "Locator" figure): page 1 of NIST's
  "Summary of Changes: NIST SP 800-53 Release 5.2.0" (August 27, 2025), cropped to the table caption
  and the SA-24 row, which is what the card's answer rests on (see
  `public/proof-collection/PROVENANCE.md`). It is a real render of that page, cut at twice its display
  width. If the walkthrough's answer changes, this picture has to change with it.

  The marked row is drawn in CSS over the picture (`.locatorBox` in home.module.css), so the box
  follows the theme tokens and the picture carries no marking of its own. Kept out of the home
  folder on purpose: that folder's guard tests forbid typed paths and three-digit numbers there.
*/
export const PROOF_LOCATOR_SNIPPET = {
  src: "/proof-collection/snippets/nist-sp800-53-r520-changes-p001-sa24.webp",
  alt: "Table 1, Changes in NIST SP 800-53 Release 5.2.0, with the row for SA-24, Design for Cyber Resiliency, marked as the cited region",
} as const;
