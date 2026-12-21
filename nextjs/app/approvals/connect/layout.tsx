import type { Metadata } from "next";

export const metadata: Metadata = {
  alternates: { canonical: "/approvals/connect" },
  openGraph: { url: "/approvals/connect", type: "website", siteName: "TAVONEL" },
  robots: { index: false, follow: false },
  title: "Connect an AI client for setup requests — TAVONEL",
  description: "Allow an MCP client to plan setups and read their status in this workspace. It cannot approve anything itself.",
};

export default function WorkflowConnectLayout({ children }: { children: React.ReactNode }) {
  return children;
}
