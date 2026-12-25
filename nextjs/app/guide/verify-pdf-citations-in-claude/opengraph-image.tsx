import { ogAlt, ogCard } from "@/lib/og-card";

export { contentType, size } from "@/lib/og-card";

export const alt = ogAlt("Verify PDF citations");
export default ogCard("Verify PDF citations", "Check a Claude citation against the PDF: ask for the exact quote and page, open it, or read source version, page and region over MCP.");
