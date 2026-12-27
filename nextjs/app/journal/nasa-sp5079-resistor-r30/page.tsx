import Article from "@/components/v34/routes/journal-resistor/resistor-article";
import { releaseGate } from "@/lib/v34/release";
import { routeMetadata, routeViewport } from "@/lib/v34/route-metadata";

export const metadata = routeMetadata("journal-resistor");
export const viewport = routeViewport("/journal/nasa-sp5079-resistor-r30");

export default async function Page() {
  await releaseGate("journal-resistor");
  return <Article />;
}
