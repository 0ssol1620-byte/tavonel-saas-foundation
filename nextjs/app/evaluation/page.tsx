





import "@/app/tavonel-public.css";
import "@/app/tavonel-stories.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import type { Metadata } from "next";
import { routeViewport } from "@/lib/v34/route-metadata";
import EvaluationPage from "@/components/evaluation-page";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";
export const viewport = routeViewport("/evaluation");

export const metadata: Metadata = { title: "Evaluate your documents in a bounded pilot — TAVONEL", description: "Agree on a bounded document evaluation before processing begins: source permissions, real questions, limits, a total cost ceiling and how evidence is checked.", openGraph: { url: "/evaluation", type: "website", siteName: "TAVONEL" }, alternates: { canonical: "/evaluation" } };
export default function Page() { return <><BreadcrumbJsonLd trail={[{ name: "Evaluation", path: "/evaluation" }]} /><EvaluationPage /></>; }
