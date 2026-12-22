import "@/app/tavonel-stories.css";
import "@/app/product-polish.css";
import Billing from "@/components/v34/routes/billing/billing";
import { releaseGate } from "@/lib/v34/release";
import { routeMetadata, routeViewport } from "@/lib/v34/route-metadata";

export const metadata = routeMetadata("billing");
export const viewport = routeViewport("/billing");
// The status lines read the commercial state at request time, as /pricing does.
export const dynamic = "force-dynamic";

export default async function Page() {
  await releaseGate("billing");
  return <Billing />;
}
