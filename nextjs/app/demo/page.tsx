





import "@/app/tavonel-public.css";
import type { Metadata } from "next";
import { routeViewport } from "@/lib/v34/route-metadata";
import SignedProductDemo from "@/components/signed-product-demo";
import { PublicSitePage } from "@/components/public-site-chrome";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";
import { signedProductDemo } from "@/lib/signed-product-demo";

export const viewport = routeViewport("/demo");

export const metadata: Metadata = {
  title: "Signed product path: a compile end to end — TAVONEL",
  description:
    "See a compile end to end: a source changes, a person reviews it, and the answer that follows opens at the page it came from, with the evidence still attached.",
  alternates: { canonical: "/demo" },
  openGraph: { url: "/demo", type: "website", siteName: "TAVONEL" },
};

export default function DemoPage() {
  return (
    <PublicSitePage template="T1" path="/demo">
      <BreadcrumbJsonLd trail={[{ name: "Signed product path", path: "/demo" }]} />
      <SignedProductDemo demo={signedProductDemo} />
    </PublicSitePage>
  );
}
