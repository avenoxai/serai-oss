"use client";

import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Leaf } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { StatusPill } from "@/components/ui-bits/status-pill";
import { hubKeys } from "@/lib/query/keys";

type GardenerSettings = {
  enabled: boolean;
  intervalHours: number;
  maxRecommendations: number;
  repairAdapter: string;
};

// Placeholder shown before the workspace settings load. Must equal @serai/core's
// DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER (packages/core/src/fleet-lanes.ts) — inlined because
// this is a client component and must not pull @serai/core into the browser bundle;
// apps/web/test/skills-dao.test.ts pins the two literals together.
const defaultGardener: GardenerSettings = {
  enabled: false,
  intervalHours: 168,
  maxRecommendations: 25,
  repairAdapter: "codex/gpt-6-astra/high"
};

function numberValue(value: string, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

// The route returns all four normalized fields. Defaults are placeholders, never evidence
// that a partial or malformed response was loaded or persisted successfully.
function isGardenerSettings(value: unknown): value is GardenerSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const settings = value as Record<string, unknown>;
  return typeof settings.enabled === "boolean"
    && typeof settings.intervalHours === "number" && Number.isFinite(settings.intervalHours) && settings.intervalHours > 0
    && typeof settings.maxRecommendations === "number" && Number.isInteger(settings.maxRecommendations) && settings.maxRecommendations >= 0
    && typeof settings.repairAdapter === "string" && settings.repairAdapter.trim().length > 0;
}

export function GardenerSettingsCard() {
  const scope = useHubScope();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<GardenerSettings>(defaultGardener);
  const [notice, setNotice] = useState("");
  const [isPending, setPending] = useState(false);
  const [isLoaded, setLoaded] = useState(false);
  const workspaceRef = useRef(scope.workspaceId);
  workspaceRef.current = scope.workspaceId;
  const sessionRef = useRef<{
    workspaceId: string;
    active: boolean;
    loaded: boolean;
    saving: boolean;
    revision: number;
    edited: Set<keyof GardenerSettings>;
  } | null>(null);

  useEffect(() => {
    setForm(defaultGardener);
    setNotice("");
    setPending(false);
    setLoaded(false);
    const workspaceId = scope.workspaceId;
    if (!workspaceId) return;
    const session = { workspaceId, active: true, loaded: false, saving: false,
      revision: 0, edited: new Set<keyof GardenerSettings>() };
    sessionRef.current = session;
    const isCurrent = () => session.active && workspaceRef.current === workspaceId;
    fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}`, { cache: "no-store" })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok || !isGardenerSettings(payload?.data?.gardener)) {
          throw new Error(typeof payload?.error === "string" ? payload.error : "Could not load gardener settings.");
        }
        if (!isCurrent()) return;
        const loaded: GardenerSettings = payload.data.gardener;
        // Inputs stay editable during loading. Hydrate only fields the user has not touched;
        // Save waits for the other workspace values so placeholders cannot overwrite them.
        setForm((current) => ({
          enabled: session.edited.has("enabled") ? current.enabled : loaded.enabled,
          intervalHours: session.edited.has("intervalHours") ? current.intervalHours : loaded.intervalHours,
          maxRecommendations: session.edited.has("maxRecommendations") ? current.maxRecommendations : loaded.maxRecommendations,
          repairAdapter: session.edited.has("repairAdapter") ? current.repairAdapter : loaded.repairAdapter
        }));
        session.loaded = true;
        setLoaded(true);
      })
      .catch((error) => {
        if (isCurrent()) setNotice(error instanceof Error ? error.message : "Could not load gardener settings.");
      });
    return () => { session.active = false; };
  }, [scope.workspaceId]);

  function edit<K extends keyof GardenerSettings>(field: K, value: GardenerSettings[K]) {
    const session = sessionRef.current;
    if (!session?.active || session.workspaceId !== scope.workspaceId) return;
    session.edited.add(field);
    session.revision += 1;
    setForm((current) => ({ ...current, [field]: value }));
  }

  function save() {
    const workspaceId = scope.workspaceId;
    if (!workspaceId) {
      setNotice("Workspace scope is required.");
      return;
    }
    const session = sessionRef.current;
    if (!session?.active || session.workspaceId !== workspaceId || !session.loaded || session.saving) return;
    const revision = session.revision;
    const isCurrent = () => session.active && workspaceRef.current === workspaceId;
    session.saving = true;
    setPending(true);
    setNotice("");
    void (async () => {
      try {
        const response = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ gardener: form })
        });
        const payload = await response.json();
        if (!response.ok) {
          if (isCurrent()) setNotice(typeof payload.error === "string" ? payload.error : "Could not save gardener settings.");
          return;
        }
        const saved = payload?.data?.gardener;
        if (!isGardenerSettings(saved)) {
          throw new Error("Could not save gardener settings.");
        }
        // A completed write still invalidates its original workspace/project even if the
        // user has navigated away. It must never update the new workspace's editor.
        void queryClient.invalidateQueries({
          queryKey: hubKeys.dashboard({ workspaceId, projectId: scope.projectId }, "skills")
        });
        if (!isCurrent()) return;
        if (session.revision === revision) {
          setForm(saved);
          setNotice("Gardener settings saved.");
        } else {
          setNotice("Earlier gardener settings saved. Your latest changes are unsaved.");
        }
      } catch (error) {
        if (isCurrent()) setNotice(error instanceof Error ? error.message : "Could not save gardener settings.");
      } finally {
        if (isCurrent()) {
          session.saving = false;
          setPending(false);
        }
      }
    })();
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-3 pb-3">
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
            <Leaf className="h-4 w-4" />
          </span>
          <div>
            <CardTitle className="text-sm">Skill gardener</CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">
              Default off - enabling activates weekly gardener passes for this workspace.
            </p>
          </div>
        </div>
        <StatusPill tone={form.enabled ? "committed" : "idle"} withDot>
          {form.enabled ? "enabled" : "off"}
        </StatusPill>
      </CardHeader>
      <CardContent className="space-y-4">
        <label className="flex items-center justify-between gap-3 text-sm">
          <span className="font-medium text-foreground">Enabled</span>
          <input
            type="checkbox"
            className="h-4 w-4"
            checked={form.enabled}
            onChange={(event) => edit("enabled", event.target.checked)}
          />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-xs text-muted-foreground">
            <span>Interval hours</span>
            <Input
              type="number"
              min={1}
              value={form.intervalHours}
              onChange={(event) => edit("intervalHours", numberValue(event.target.value, form.intervalHours))}
            />
          </label>
          <label className="space-y-1 text-xs text-muted-foreground">
            <span>Max recommendations</span>
            <Input
              type="number"
              min={0}
              value={form.maxRecommendations}
              onChange={(event) => edit("maxRecommendations", numberValue(event.target.value, form.maxRecommendations))}
            />
          </label>
        </div>
        <label className="space-y-1 text-xs text-muted-foreground">
          <span>Repair adapter</span>
          <Input
            value={form.repairAdapter}
            onChange={(event) => edit("repairAdapter", event.target.value)}
          />
        </label>
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">{notice}</p>
          <Button type="button" size="sm" disabled={isPending || !isLoaded || sessionRef.current?.workspaceId !== scope.workspaceId} onClick={save}>
            Save
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
