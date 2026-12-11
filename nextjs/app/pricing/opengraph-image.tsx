import { ogAlt, ogCard } from "@/lib/og-card";
import { BILLING_OFFERS } from "@/lib/billing-catalog";
import { TRIAL_ALLOWANCE } from "@/lib/site-navigation";

export { contentType, size } from "@/lib/og-card";

// Conversion pass 2026-11-09 (funnel audit quick win): the share card carries the catalog's prices, read, not retyped.
const { personal, business } = BILLING_OFFERS;
export const alt = ogAlt("Pricing");
export default ogCard(
  "Pricing",
  `Free ${TRIAL_ALLOWANCE.days}-day evaluation. ${personal.label} $${personal.priceUsd}/month to ${business.label} $${business.priceUsd}/month. Hard spend limits.`,
);
