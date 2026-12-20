import { ogAlt, ogCard } from "@/lib/og-card";
import { v34Route } from "@/lib/v34/routes";

export { contentType, size } from "@/lib/og-card";

const route = v34Route("enterprise");

export const alt = ogAlt("Enterprise");

export default ogCard("Enterprise", route.description);
