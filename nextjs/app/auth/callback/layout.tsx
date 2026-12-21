import type { Metadata, Viewport } from "next";

// The callback stands on the one dark ground (#0b1012), so the browser chrome does too.
export const viewport: Viewport = { themeColor: "#0b1012", colorScheme: "dark" };

export const metadata: Metadata = {
  alternates: { canonical: "/auth/callback" },
  // Not a marketing page: an authenticated or transient surface must not be
  // indexed, and must not compete with a public page for the same canonical.
  robots: { index: false, follow: false },
  openGraph: { url: "/auth/callback" },
  title: "Signing in — TAVONEL",
  description: "Completing sign-in to a tenant-scoped TAVONEL workspace.",
};

export default function AuthCallbackLayout({ children }: { children: React.ReactNode }) {
  return children;
}
