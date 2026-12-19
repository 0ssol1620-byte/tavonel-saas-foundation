import { ogAlt, ogCard } from "@/lib/og-card";
import { BILLING_OFFERS } from "@/lib/billing-catalog";
import { TRIAL_ALLOWANCE } from "@/lib/site-navigation";

export { contentType, size } from "@/lib/og-card";

// Conversion pass 2026-11-09 (funnel audit quick win): the share card carries the catalog's prices, read, not retyped.
const { personal, business } = BILLING_OFFERS;
const title = "Pricing — Tavonel C-1";
export const alt = ogAlt(title);
export default ogCard(
  title,
  `Free ${TRIAL_ALLOWANCE.days}-day evaluation. ${personal.label} $${personal.priceUsd}/month to ${business.label} $${business.priceUsd}/month. Hard spend limits.`,
);
