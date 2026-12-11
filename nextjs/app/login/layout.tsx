import type { Metadata, Viewport } from "next";

// Direction C (2026-11-04): sign-in stands on the warm canvas with the workspace it opens.
export const viewport: Viewport = { themeColor: "#f7f8f4", colorScheme: "light" };

/**
 * The title lives here, beside the viewport, for the sign-in surface as a whole; the page is a server
 * component that hands its client body the plans' availability (`./page.tsx`). All three surfaces used to share one title, which made a workspace tab and a marketing tab
 * indistinguishable in a browser with both open.
 */
export const metadata: Metadata = {
  alternates: { canonical: "/login" },
  openGraph: { url: "/login", type: "website", siteName: "TAVONEL" },
  // Not a marketing page: an authenticated or transient surface must not be
  // indexed, and must not compete with a public page for the same canonical.
  robots: { index: false, follow: false },
  title: "Sign in — TAVONEL",
  description: "Open your private, tenant-scoped TAVONEL workspace.",
};

export default function LoginLayout({ children }: { children: React.ReactNode }) {
  return children;
}
