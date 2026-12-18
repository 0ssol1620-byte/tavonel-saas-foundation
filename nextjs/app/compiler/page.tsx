import Compiler from "@/components/v34/routes/compiler/compiler";
import { releaseGate } from "@/lib/v34/release";
import { routeMetadata, routeViewport } from "@/lib/v34/route-metadata";

export const metadata = routeMetadata("compiler");
export const viewport = routeViewport("/compiler");
// Prerendered: the page reads only env (the primary action is an href), and releaseGate() makes a held route dynamic by itself.

export default async function Page() {
  await releaseGate("compiler");
  return <Compiler />;
}
