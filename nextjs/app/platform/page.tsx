import Platform from "@/components/v34/routes/platform/platform";
import { releaseGate } from "@/lib/v34/release";
import { routeMetadata, routeViewport } from "@/lib/v34/route-metadata";

export const metadata = routeMetadata("platform");
export const viewport = routeViewport("/platform");
// Prerendered: the page reads only env (the primary action is an href), and releaseGate() makes a held route dynamic by itself.

export default async function Page() {
  await releaseGate("platform");
  return <Platform />;
}
