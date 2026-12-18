





import "@/app/tavonel-public.css";
import Evidence from "@/components/v34/routes/evidence/evidence";
// The Hangul splits of Wanted Sans Variable are route-scoped since 2026-12-08: this route draws a
// Hangul glyph, so it imports the sheet globals.css no longer does.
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
