import Compare from "@/components/v34/routes/compare/compare";
import { releaseGate } from "@/lib/v34/release";
import { routeMetadata, routeViewport } from "@/lib/v34/route-metadata";

export const metadata = routeMetadata("compare");
export const viewport = routeViewport("/compare");

export default async function Page() {
  await releaseGate("compare");
  return <Compare />;
}
