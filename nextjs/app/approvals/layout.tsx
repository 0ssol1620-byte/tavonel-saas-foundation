import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { workflowMcpEnabled } from "@/lib/workflow-mcp";

// Read per request: the switch is a runtime environment value, not a build-time one.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  // Transient, per-person surfaces: never indexed, never cached by a shared cache.
  robots: { index: false, follow: false },
  referrer: "no-referrer",
  title: "Approve a workflow request — TAVONEL",
  description: "Review and approve, deny or revoke a setup request your AI client prepared for this workspace.",
};

/* W35-03b: the approval and connection screens of the Workflow Control MCP. They do not exist until TAVONEL_WORKFLOW_MCP_ENABLED is exactly "true". */
export default function ApprovalsLayout({ children }: { children: React.ReactNode }) {
  if (!workflowMcpEnabled()) notFound();
  return children;
}
