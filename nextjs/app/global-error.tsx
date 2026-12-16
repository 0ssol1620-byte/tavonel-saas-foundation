"use client";

import { useEffect } from "react";

/**
 * The last resort.
 *
 * `global-error.tsx` replaces the root layout itself, so it cannot rely on the stylesheet, the
 * fonts or any component the layout brings -- it has to render correctly with nothing loaded.
 * Everything here is therefore inline and self-contained, and the palette is written out rather
 * than read from tokens that may never have arrived.
 *
 * Reporting: when SENTRY_DSN is set, the error is handed to Sentry. The SDK is imported lazily
 * behind that gate, so it is not in the page's initial bundle and an unconfigured deployment sends
 * nothing. SENTRY_DSN is a server variable, so in the browser the gate is closed and this is
 * inert; server-side failures are reported by `onRequestError` in instrumentation.ts.
 */

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    if (process.env.SENTRY_DSN) void import("@sentry/nextjs").then((Sentry) => Sentry.captureException(error));
  }, [error]);
  return (
    <html lang="en" style={{ colorScheme: "dark" }}>
      <body style={{ margin: 0, background: "#08090A", color: "#9AA3A8" }}>
        <div
          style={{
            minHeight: "100vh",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "32px 20px",
            fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif",
            lineHeight: 1.65,
          }}
        >
          <main style={{ maxWidth: 460, width: "100%" }}>
            <p
              style={{
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                fontSize: 12,
                letterSpacing: "0.16em",
                color: "#7D878D",
                margin: "0 0 14px",
              }}
            >
              TAVONEL
            </p>
            <h1 style={{ margin: "0 0 14px", fontSize: 30, lineHeight: 1.2, color: "#EDEAE4", fontWeight: 600 }}>
              The application stopped loading.
            </h1>
            <p style={{ margin: "0 0 22px", fontSize: 15.5 }}>
              This failed before the page could be drawn. Your documents, credits and access are
              unaffected &mdash; none of them can be changed by a failure at this stage.
            </p>
            <button
              type="button"
              onClick={reset}
              style={{
                font: "inherit",
                fontSize: 13,
                letterSpacing: "0.08em",
                // BQ-136: an outline, not a filled mint block. Nothing else on this site
                // has a solid accent button, and the one place a reader meets one is the
                // screen that has already told them the application failed to load.
                // The outline is still a control edge: #6B7280 is --v34-d-control-border, 4.1:1 on the ground (it was #3A4045, 1.9:1).
                color: "#EDEAE4",
                background: "transparent",
                border: "1px solid #6B7280",
                borderRadius: 2,
                padding: "11px 18px",
                cursor: "pointer",
              }}
            >
              Reload
            </button>
            {error.digest ? (
              <p
                style={{
                  margin: "20px 0 0",
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                  fontSize: 12,
                  color: "#7D878D",
                }}
              >
                Reference {error.digest}
              </p>
            ) : null}
          </main>
        </div>
      </body>
    </html>
  );
}
