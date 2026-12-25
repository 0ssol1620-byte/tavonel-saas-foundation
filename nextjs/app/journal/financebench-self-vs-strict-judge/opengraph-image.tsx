import { ogAlt, ogCard } from "@/lib/og-card";
import { v34Route } from "@/lib/v34/routes";

export { contentType, size } from "@/lib/og-card";

const route = v34Route("journal-financebench");

export const alt = ogAlt(`${route.ogLabel}: ${route.heading}`);
export default ogCard(route.ogLabel, route.description);
