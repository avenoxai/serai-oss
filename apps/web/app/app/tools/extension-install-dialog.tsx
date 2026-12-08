"use client";

import { useState } from "react";
import { PlugZap, Store } from "lucide-react";
import type { ExtensionSourceType } from "@serai/core";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from "@/components/ui/dialog";
import type { ExtensionCatalogRow } from "@/lib/dao/extensions";
import { networkErrorNotice } from "@/lib/mutation-notice";

const MCP_SOURCE_TYPES: ExtensionSourceType[] = ["mcp-stdio", "mcp-streamable-http"];
const FIELD_CLASS = "w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs";
const INSTALL_FAILURE_MESSAGE = "Install was not confirmed. Please retry.";

// PRD operator-activation-loop E2 (E2.A3). The governed web-native install path. Installs
// a catalog extension at workspace scope through the SAME unified graph-mutation envelope
// (install_extension) the CLI/MCP use, so a receipt + resource_version + readiness persist
// identically. Credentials are entered (and stored) only as vault:// references — a raw
// secret is rejected by the core install guard before any row is written.
export function ExtensionInstallDialog({
  variant,
  rows,
  actorId,
  workspaceId,
  projectId,
  onInstalled
}: {
  variant: "all" | "mcp";
  rows: ExtensionCatalogRow[];
  actorId: string;
  workspaceId: string;
  projectId: string;
  onInstalled: () => void;
}) {
  const installable = rows.filter(
    (row) => !row.install && (variant === "all" || MCP_SOURCE_TYPES.includes(row.catalog.sourceType))
  );
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const [credentialRefs, setCredentialRefs] = useState<Record<string, string>>({});
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selected = installable.find((row) => row.catalog.id === selectedId);
  const requirements = selected?.catalog.credentialRequirements ?? [];

  const reset = () => {
    setSelectedId("");
    setCredentialRefs({});
    setError(null);
  };

  const install = async () => {
    if (!selected) {
      setError("Select a catalog entry to install.");
      return;
    }
    setWorking(true);
    setError(null);
    try {
      const refs = Object.fromEntries(Object.entries(credentialRefs).filter(([, value]) => value.trim().length > 0));
      const res = await fetch("/api/graph/mutations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          // Let the route default the project when none is in scope (install is
          // workspace-scoped; an empty string would not trip the route's ?? default).
          projectId: projectId || undefined,
          actorId,
          mutationType: "install_extension",
          params: { catalogEntryId: selected.catalog.id, credentialRefs: refs }
        })
      });
      const body = (await res.json().catch(() => null)) as {
        error?: unknown;
        result?: { applied?: unknown; decisionReason?: unknown };
      } | null;
      // A 2xx response alone does not confirm the governed install. Keep the draft
      // until the route explicitly reports applied:true, including on a retry.
      if (!res.ok || body?.result?.applied !== true) {
        const message = body?.error ?? body?.result?.decisionReason;
        setError(typeof message === "string" && message.trim() ? message : INSTALL_FAILURE_MESSAGE);
        return;
      }
      onInstalled();
      setOpen(false);
      reset();
    } catch (e) {
      setError(networkErrorNotice(e, INSTALL_FAILURE_MESSAGE));
    } finally {
      setWorking(false);
    }
  };

  // RDM1001-44: this variant installs an MCP entry that is already in the catalog; it does not
  // register a new MCP server. The label says so, and the dialog names the tool that does.
  const label = variant === "mcp" ? "Install MCP" : "Install Extension";
  const Icon = variant === "mcp" ? PlugZap : Store;
  const empty = installable.length === 0;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) reset();
      }}
    >
      <DialogTrigger asChild>
        <Button
          variant={variant === "mcp" ? "outline" : "default"}
          size="sm"
          disabled={empty}
          title={
            empty
              ? variant === "mcp"
                ? "No uninstalled MCP catalog entries."
                : "Every catalog entry is already installed."
              : "Install a catalog extension at workspace scope (writes a receipt and readiness)."
          }
        >
          <Icon data-icon="inline-start" />
          {label}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{variant === "mcp" ? "Install an MCP extension from the catalog" : "Install an extension"}</DialogTitle>
          <DialogDescription>
            Installs at workspace scope through the governed mutation envelope — a receipt and readiness state
            persist exactly as on the CLI/MCP path. Credentials are stored only as vault:// references.
            {variant === "mcp"
              ? " Registering an MCP server that is not in the catalog uses the hub_register_mcp_connection MCP tool."
              : null}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <label className="text-xs font-medium text-foreground" htmlFor="ext-install-entry">
            Catalog entry
          </label>
          <select
            id="ext-install-entry"
            className={FIELD_CLASS}
            value={selectedId}
            onChange={(e) => {
              setSelectedId(e.target.value);
              setCredentialRefs({});
              setError(null);
            }}
          >
            <option value="">Select an extension…</option>
            {installable.map((row) => (
              <option key={row.catalog.id} value={row.catalog.id}>
                {row.catalog.displayName} ({row.catalog.sourceType})
              </option>
            ))}
          </select>
          {requirements.map((req) => (
            <div key={req.key} className="flex flex-col gap-1">
              <label className="text-xs text-muted-foreground" htmlFor={`cred-${req.key}`}>
                {req.label}
                {req.required ? " *" : ""}
              </label>
              <input
                id={`cred-${req.key}`}
                className={FIELD_CLASS}
                placeholder="vault://provider/path"
                value={credentialRefs[req.key] ?? ""}
                onChange={(e) => setCredentialRefs((prev) => ({ ...prev, [req.key]: e.target.value }))}
              />
            </div>
          ))}
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" size="sm" disabled={working}>
              Cancel
            </Button>
          </DialogClose>
          <Button size="sm" onClick={install} disabled={working || !selectedId}>
            {working ? "Installing…" : "Install"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
