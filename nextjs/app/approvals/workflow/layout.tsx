import type { Metadata } from "next";

export const metadata: Metadata = {
  alternates: { canonical: "/approvals/workflow" },
  openGraph: { url: "/approvals/workflow", type: "website", siteName: "TAVONEL" },
  robots: { index: false, follow: false },
  title: "Approve a setup request — TAVONEL",
  description: "Review exactly what an AI client asks to build from your sources, with the price quote and cost cap, then approve, deny or take back the approval.",
};

export default function WorkflowApprovalLayout({ children }: { children: React.ReactNode }) {
  return children;
}
