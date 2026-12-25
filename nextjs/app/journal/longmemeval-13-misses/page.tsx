import Article from "@/components/v34/routes/journal-lme-misses/lme-misses-article";
import { releaseGate } from "@/lib/v34/release";
import { routeMetadata, routeViewport } from "@/lib/v34/route-metadata";

export const metadata = routeMetadata("journal-lme-misses");
export const viewport = routeViewport("/journal/longmemeval-13-misses");

export default async function Page() {
  await releaseGate("journal-lme-misses");
  return <Article />;
}
