





import "@/app/tavonel-public.css";
import "@/app/tavonel-docs.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import type { Metadata } from "next";
import { routeViewport } from "@/lib/v34/route-metadata";
import { GuidePage } from "@/components/guide/guide-page";
import { pageMetadata } from "@/lib/page-seo";

/* EN-1. The product guide; the copy is `lib/guide-content.ts`, the page is `components/guide/guide-page.tsx`. */
export const viewport = routeViewport("/guide");

export const metadata: Metadata = pageMetadata({
  title: "Product guide: use TAVONEL screen by screen — TAVONEL",
  description: "Use what TAVONEL offers today, step by step: the public Compiled World, its evidence and changes, the signed sample, API reads with no key and the MCP bridge.",
  canonical: "/guide",
});

export default function Page() {
  return <GuidePage language="en" />;
}
