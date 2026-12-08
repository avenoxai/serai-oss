"use client";

import { useEffect } from "react";
import { logClientError } from "@/lib/client-error-log";

// Global error boundary — the ONLY boundary that catches throws from the root layout, the hub
// layout (app/app/layout.tsx awaits listProjects/listWorkspaces/getLayoutShellData before it can
// render AppShell), the marketing landing, and /login. A segment-level error.tsx does NOT catch
// errors thrown by the layout in its own segment — those propagate to the parent, which is absent
// here, so without this file those throws render Next's bare unstyled "Application error" page.
//
// global-error replaces the WHOLE document, so it must render its own <html>/<body>. It only ever
// renders when nothing else caught the throw, so it stays deliberately minimal (no app chrome,
// inline styles so it works even if the stylesheet is what failed to load).
export default function GlobalError({
  error,
  reset
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    logClientError("Global app error", error);
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "#0b0a09",
          color: "#ede6d6",
          fontFamily:
            "ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif"
        }}
      >
        <main style={{ maxWidth: "32rem", padding: "2rem", textAlign: "center" }}>
          <h1 style={{ fontSize: "1.25rem", fontWeight: 600, margin: "0 0 0.5rem" }}>
            Something went wrong
          </h1>
          <p style={{ fontSize: "0.875rem", lineHeight: 1.6, color: "#9a948a", margin: "0 0 1.5rem" }}>
            The app hit an unexpected error and couldn&apos;t finish loading this page. Retrying often
            clears it.
          </p>
          {error.digest ? (
            <p style={{ fontFamily: "ui-monospace, monospace", fontSize: "0.6875rem", color: "#6f6a62", margin: "0 0 1.5rem" }}>
              ref: {error.digest}
            </p>
          ) : null}
          <button
            type="button"
            onClick={reset}
            style={{
              cursor: "pointer",
              borderRadius: "0.5rem",
              border: "1px solid #2b2722",
              background: "#161310",
              color: "#ede6d6",
              padding: "0.5rem 1.25rem",
              fontSize: "0.875rem"
            }}
          >
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
