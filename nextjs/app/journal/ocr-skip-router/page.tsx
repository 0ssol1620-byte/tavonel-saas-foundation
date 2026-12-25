import Article from "@/components/v34/routes/journal-ocr-skip/ocr-skip-article";
import { releaseGate } from "@/lib/v34/release";
import { routeMetadata, routeViewport } from "@/lib/v34/route-metadata";

export const metadata = routeMetadata("journal-ocr-skip");
export const viewport = routeViewport("/journal/ocr-skip-router");

export default async function Page() {
  await releaseGate("journal-ocr-skip");
  return <Article />;
}
