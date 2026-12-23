import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Accept invitation — TAVONEL",
  description: "Join a TAVONEL workspace you were invited to.",
  alternates: { canonical: "/workspace/invite" },
  openGraph: { url: "/workspace/invite", type: "website", siteName: "TAVONEL" },
  // The address may carry an invitation token (?token=); never hand it on as a Referer.
  referrer: "no-referrer",
};

export default function WorkspaceInviteLayout({ children }: { children: React.ReactNode }) {
  return children;
}
