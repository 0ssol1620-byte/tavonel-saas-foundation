import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ProposalApproval } from "@/components/proposal-approval";
import { remoteMcpProposeEnabled } from "@/lib/remote-mcp";

// Read per request: the switch is a runtime environment value, not a build-time one.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  robots: { index: false, follow: false },
  referrer: "no-referrer",
  title: "Approve a World proposal — TAVONEL",
  description: "Review the Worlds your AI client proposed from your sources, then queue their compiles or leave them.",
};

export default function ProposalApprovalPage() {
  if (!remoteMcpProposeEnabled()) notFound();
  return <ProposalApproval />;
}
