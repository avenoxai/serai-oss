"use client";

import { Check, Copy, KeyRound, Loader2, Plus, Trash2 } from "lucide-react";
import { FormEvent, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@/components/ui/table";
import { StatusPill } from "@/components/ui-bits/status-pill";
import { copyTextToClipboard } from "./clipboard";

type ApiKey = {
  id: string;
  label: string;
  keyPreview: string;
  createdAt: string;
  lastUsedAt?: string;
  expiresAt?: string;
  revokedAt?: string;
};

type ApiKeyResponse = {
  data?: {
    source: "demo" | "supabase";
    keys?: ApiKey[];
    key?: ApiKey;
    rawKey?: string;
  };
  error?: string;
};

function keyStatus(key: ApiKey, now: number): "active" | "expired" | "revoked" {
  if (key.revokedAt) return "revoked";
  if (key.expiresAt && !(Date.parse(key.expiresAt) > now)) return "expired";
  return "active";
}

function formatDate(value?: string): string {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(date);
}

function toIsoFromLocal(value: string): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

export function ApiKeysPanel() {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [label, setLabel] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [rawKey, setRawKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const activeCount = useMemo(() => keys.filter((key) => keyStatus(key, now) === "active").length, [keys, now]);

  useEffect(() => {
    const nextExpiry = Math.min(...keys
      .filter((key) => !key.revokedAt && key.expiresAt)
      .map((key) => Date.parse(key.expiresAt!))
      .filter((expiry) => expiry > now));
    if (!Number.isFinite(nextExpiry)) return;
    // Recheck long-lived keys before the browser's maximum timeout overflows.
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, Math.min(nextExpiry - Date.now(), 2_147_483_647)));
    return () => clearTimeout(timer);
  }, [keys, now]);

  useEffect(() => {
    let current = true;
    async function loadKeys() {
      setLoading(true);
      setError(null);
      try {
        const response = await fetch("/api/profile/api-keys", { cache: "no-store" });
        const payload = (await response.json().catch(() => ({}))) as ApiKeyResponse;
        if (!response.ok) throw new Error(payload.error ?? "Could not load API keys.");
        if (current) setKeys(payload.data?.keys ?? []);
      } catch (err) {
        if (current) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (current) setLoading(false);
      }
    }
    void loadKeys();
    return () => { current = false; };
  }, []);

  async function createKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const nextLabel = label.trim();
    if (loading || saving || !nextLabel) return;
    setSaving(true);
    setError(null);
    try {
      const response = await fetch("/api/profile/api-keys", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: nextLabel, expiresAt: toIsoFromLocal(expiresAt) })
      });
      const payload = (await response.json().catch(() => ({}))) as ApiKeyResponse;
      if (!response.ok || !payload.data?.key || !payload.data.rawKey) {
        throw new Error(payload.error ?? "Could not create API key.");
      }
      setKeys((current) => [payload.data!.key!, ...current]);
      setRawKey(payload.data.rawKey);
      setCopied(false);
      setLabel("");
      setExpiresAt("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function revokeKey(keyId: string) {
    setError(null);
    try {
      const response = await fetch(`/api/profile/api-keys/${encodeURIComponent(keyId)}`, {
        method: "DELETE"
      });
      const payload = (await response.json().catch(() => ({}))) as ApiKeyResponse;
      if (!response.ok || !payload.data?.key) throw new Error(payload.error ?? "Could not revoke API key.");
      setKeys((current) => current.map((key) => (key.id === keyId ? payload.data!.key! : key)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function copyRawKey() {
    if (!rawKey) return;
    let result: Awaited<ReturnType<typeof copyTextToClipboard>>;
    if (navigator.clipboard) {
      try {
        await navigator.clipboard?.writeText(rawKey);
        result = { ok: true };
      } catch {
        result = await copyTextToClipboard(rawKey, { clipboard: null });
      }
    } else {
      result = await copyTextToClipboard(rawKey, { clipboard: null });
    }
    if (!result.ok) {
      setCopied(false);
      setError(result.error);
      return;
    }
    setError(null);
    setCopied(true);
  }

  function dismissRawKey() {
    setRawKey(null);
    setCopied(false);
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-3 pb-3">
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
            <KeyRound className="h-4 w-4" />
          </span>
          <div>
            <CardTitle className="text-sm">Owner API keys</CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">Full-account bearer keys for the owner REST API.</p>
          </div>
        </div>
        <StatusPill tone={activeCount > 0 ? "committed" : "idle"} withDot>
          {activeCount} active
        </StatusPill>
      </CardHeader>
      <CardContent className="space-y-4">
        <form className="grid gap-3 md:grid-cols-[minmax(0,1fr)_220px_auto]" onSubmit={createKey}>
          <Input
            aria-label="API key label"
            placeholder="Key label"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
          />
          <Input
            aria-label="API key expiry"
            type="datetime-local"
            value={expiresAt}
            onChange={(event) => setExpiresAt(event.target.value)}
          />
          <Button type="submit" disabled={loading || saving || !label.trim()}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
            Create
          </Button>
        </form>

        {rawKey ? (
          <div className="rounded-md border border-primary/40 bg-muted/40 p-3">
            <p className="text-xs font-medium text-foreground">
              Copy this key now — it won&apos;t be shown again.
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              We only store a hash. If you lose it, rotate the key; it can&apos;t be recovered.
            </p>
            <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <code className="break-all text-xs text-foreground">{rawKey}</code>
              <div className="flex shrink-0 items-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={copyRawKey}>
                  {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                  {copied ? "Copied" : "Copy"}
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={dismissRawKey}>
                  {copied ? "Done" : "Dismiss"}
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {error ? <p className="text-xs text-destructive">{error}</p> : null}

        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Label</TableHead>
              <TableHead>Key</TableHead>
              <TableHead>Created</TableHead>
              <TableHead>Last Used</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="w-12 text-right"> </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow>
                <TableCell colSpan={6} className="text-muted-foreground">
                  Loading...
                </TableCell>
              </TableRow>
            ) : keys.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="text-muted-foreground">
                  No keys yet.
                </TableCell>
              </TableRow>
            ) : (
              keys.map((key) => (
                <TableRow key={key.id}>
                  <TableCell className="font-medium">{key.label}</TableCell>
                  <TableCell className="font-mono text-xs">{key.keyPreview}</TableCell>
                  <TableCell>{formatDate(key.createdAt)}</TableCell>
                  <TableCell>{formatDate(key.lastUsedAt)}</TableCell>
                  <TableCell>
                    <StatusPill tone={keyStatus(key, now) === "active" ? "committed" : "idle"} withDot>
                      {keyStatus(key, now)}
                    </StatusPill>
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      disabled={Boolean(key.revokedAt)}
                      onClick={() => void revokeKey(key.id)}
                      title="Revoke key"
                    >
                      <Trash2 className="h-4 w-4" />
                      <span className="sr-only">Revoke key</span>
                    </Button>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
