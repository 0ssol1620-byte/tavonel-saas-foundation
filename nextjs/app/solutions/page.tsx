





import "@/app/tavonel-public.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import RouteJsonLd from "@/components/v34/shell/route-json-ld";
import V34Page from "@/components/v34/shell/v34-page";
import { SolutionsBody } from "@/components/v34/routes/solutions/solutions";
import { releaseGate } from "@/lib/v34/release";
import { routeMetadata, routeViewport } from "@/lib/v34/route-metadata";

/*
  /solutions in V34: registry metadata, the release gate, then the body. The five workflow pages
  under /solutions/[slug] are unchanged; the body reads their SOLUTIONS record for its cards.

  Static on purpose: do not add `force-dynamic`. The body reads the SOLUTIONS record from the
  `[slug]` page module, which reaches `lib/explore-sample`, and that compiles five sample Worlds at
  import (about 27s of CPU). Rendered per request, a new server instance made a visitor wait for it.
  The primary action comes from the build environment, as on the other prerendered V34 routes, and
  an environment change needs a new deployment.
*/
export const metadata = routeMetadata("solutions");
export const viewport = routeViewport("/solutions");

export default async function SolutionsPage() {
  await releaseGate("solutions");
  return (
    <V34Page route="solutions">
      <RouteJsonLd route="solutions" />
      <SolutionsBody />
    </V34Page>
  );
}
