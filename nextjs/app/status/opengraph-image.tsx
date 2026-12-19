import { ogAlt, ogCard } from "@/lib/og-card";

export { contentType, size } from "@/lib/og-card";

export const alt = ogAlt("Service status");

export default ogCard("Service status", "Component-by-component state of the active deployment, the last synthetic probe result, and where to report service impact.");
