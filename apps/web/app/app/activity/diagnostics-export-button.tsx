"use client";

import { useState } from "react";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";

// T1-17: diagnostics bundle creation is a durable, write-gated POST — a plain
// <a href> GET link can no longer trigger it. This button creates the bundle and
// downloads the JSON it returns.
export function DiagnosticsExportButton() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  async function exportDiagnostics() {
    setBusy(true);
    setError(undefined);
    try {
      const response = await fetch("/api/diagnostics?limit=100", { method: "POST" });
      const payload = await response.json();
      if (!response.ok) {
        setError(typeof payload?.error === "string" ? payload.error : `Export failed (${response.status}).`);
        return;
      }
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `serai-diagnostics-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Export failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-center gap-2">
      {error ? <span className="text-xs text-destructive">{error}</span> : null}
      <Button size="sm" variant="outline" onClick={exportDiagnostics} disabled={busy}>
        <Download className="mr-2 size-4" />
        {busy ? "Exporting…" : "Export"}
      </Button>
    </div>
  );
}
