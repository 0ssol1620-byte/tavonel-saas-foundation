import Article from "@/components/v34/routes/journal-financebench/financebench-article";
import { releaseGate } from "@/lib/v34/release";
import { routeMetadata, routeViewport } from "@/lib/v34/route-metadata";

export const metadata = routeMetadata("journal-financebench");
export const viewport = routeViewport("/journal/financebench-self-vs-strict-judge");

export default async function Page() {
  await releaseGate("journal-financebench");
  return <Article />;
}
