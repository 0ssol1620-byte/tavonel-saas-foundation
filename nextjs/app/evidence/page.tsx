import Evidence from "@/components/v34/routes/evidence/evidence";
// Route-scoped Hangul subsets pinned to this route by lib/visual-refinement.test.ts (2026-12-08).
import "@/app/wanted-sans-korean.css";
import { sampleEvidencePage } from "@/lib/evidence-regions";
import { releaseGate } from "@/lib/v34/release";
import { routeMetadata, routeViewport } from "@/lib/v34/route-metadata";

export const metadata = routeMetadata("evidence");
export const viewport = routeViewport("/evidence");

export default async function Page() {
  await releaseGate("evidence");
  return <Evidence view={sampleEvidencePage()} />;
}
