"use client";

import { Bot, Layers, ShieldCheck, Users } from "lucide-react";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { CopyCommand } from "@/components/ui-bits/copy-command";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { EmptyState } from "@/components/ui-bits/empty-state";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatusPill } from "@/components/ui-bits/status-pill";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import type { CrewDashboard } from "@/lib/dao/dashboard";
import { useDashboardQuery } from "@/lib/query/hooks";
import CrewLoading from "./loading";

const layerLabel: Record<string, string> = {
  workspace: "Workspace",
  project: "Project",
  "seat-profile": "Seat (crew)",
  soul: "Soul (persona)",
  surface: "Surface",
  task: "Task"
};

export function CrewPageClient() {
  const scope = useHubScope();
  const query = useDashboardQuery<CrewDashboard>("crew", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });

  if (!scope.workspaceId) return <PageHeader title="Crew" subtitle="Workspace scope is required." />;
  if (query.isPending) return <CrewLoading />;
  if (query.isError) {
    return (
      <div className="space-y-6">
        <PageHeader
          title="Crew"
          subtitle="Seat profiles + agent registrations for whoever the agent operates on behalf of."
        />
        <DataStatePanel state={dataStateFromErrorMessage(query.error.message)} />
      </div>
    );
  }
  const data = query.data.data;
  const activeProfile = data.profiles.find((profile) => profile.status === "active");

  return (
    <div className="space-y-8">
      <PageHeader
        title="Crew"
        subtitle="Seat profiles + agent registrations. The human you operate for, with a Run As binding the agent inherits at session start."
        actions={<CopyCommand command="hub seat-profile --help" label="CLI setup" className="w-72" />}
      />

      <section className="grid gap-3 md:grid-cols-4">
        {data.stats.map((stat) => (
          <div key={stat.label} className="rounded-xl border border-border bg-card shadow px-4 py-3">
            <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{stat.label}</p>
            <p className="mt-2 text-xl font-semibold text-foreground">{stat.value}</p>
            <p className="mt-1 text-xs text-muted-foreground">{stat.detail}</p>
          </div>
        ))}
      </section>

      <section className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="space-y-4">
          {data.profiles.length === 0 ? (
            <EmptyState
              title="No Crew profiles yet"
              description="Create a seat profile through the CLI setup command above, then bind an agent to it."
            />
          ) : data.profiles.map((profile) => (
            <article key={profile.id} className="rounded-xl border border-border bg-card shadow p-5">
              <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusPill tone={profile.status === "active" ? "healthy" : "neutral"} withDot>
                      {profile.status}
                    </StatusPill>
                    <StatusPill tone="neutral">{profile.scope}</StatusPill>
                    <StatusPill tone="neutral">{profile.injectionMode}</StatusPill>
                  </div>
                  <div>
                    <h2 className="flex items-center gap-2 text-lg font-semibold text-foreground">
                      <Users className="h-5 w-5 text-muted-foreground" />
                      {profile.preferredName}
                      {profile.handle && (
                        <span className="text-sm font-normal text-muted-foreground">@{profile.handle}</span>
                      )}
                      {profile.pronouns && (
                        <span className="text-sm font-normal text-muted-foreground">· {profile.pronouns}</span>
                      )}
                    </h2>
                    <p className="mt-1 text-sm font-medium text-foreground">{profile.roleSummary}</p>
                    <p className="mt-2 max-w-3xl text-sm leading-relaxed text-muted-foreground">{profile.briefingPreview}</p>
                  </div>
                </div>
              </div>

              <div className="mt-5 grid gap-4 lg:grid-cols-[minmax(0,1fr)_280px]">
                <div>
                  <p className="mb-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Tone Tags</p>
                  <div className="flex flex-wrap gap-2">
                    {profile.toneTags.map((tag) => (
                      <span key={tag} className="rounded-md border border-border bg-background px-2.5 py-1 text-xs text-muted-foreground">
                        {tag}
                      </span>
                    ))}
                  </div>
                  <p className="mt-5 mb-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Expertise</p>
                  <div className="flex flex-wrap gap-2">
                    {profile.expertiseTags.map((tag) => (
                      <span key={tag} className="rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground">
                        {tag}
                      </span>
                    ))}
                  </div>
                  <p className="mt-5 mb-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Applies To</p>
                  <div className="flex flex-wrap gap-2">
                    {profile.appliesTo.map((surface) => (
                      <span key={surface} className="rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground">
                        {surface}
                      </span>
                    ))}
                  </div>
                </div>

                <div className="rounded-md border border-border bg-background p-3 text-xs">
                  <div className="flex items-center gap-2 text-foreground">
                    <ShieldCheck className="h-4 w-4" />
                    <span className="font-medium">Operator Card</span>
                  </div>
                  <dl className="mt-3 space-y-2 text-muted-foreground">
                    <div className="flex items-center justify-between gap-3">
                      <dt>Visibility</dt>
                      <dd className="font-medium text-foreground">{profile.visibility}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt>Languages</dt>
                      <dd className="font-medium text-foreground">{profile.languages.join(", ") || "—"}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt>Timezone</dt>
                      <dd className="font-medium text-foreground">{profile.timezone ?? "—"}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt>Updated</dt>
                      <dd className="font-medium text-foreground">{profile.updatedMinAgo}m ago</dd>
                    </div>
                  </dl>
                </div>
              </div>
            </article>
          ))}

          <section className="rounded-xl border border-border bg-card shadow p-5">
            <div className="flex items-center justify-between">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <Bot className="h-4 w-4 text-muted-foreground" />
                Active Agent Registrations
              </h2>
              <span className="text-xs text-muted-foreground">Binding is CLI-only</span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Each registration is a per-session &ldquo;Run As&rdquo; binding between an external agent (HubActor) and a seat profile. The
              receipt is the audit anchor.
            </p>
            <div className="mt-4 space-y-2">
              {data.registrations.length === 0 ? (
                <div className="space-y-2">
                  <p className="text-xs text-muted-foreground">No active registrations. Bind an enrolled agent after creating a seat profile.</p>
                  <CopyCommand command="hub bind-agent --help" label="CLI" />
                </div>
              ) : data.registrations.map((reg) => (
                <div
                  key={reg.id}
                  className="flex items-center justify-between gap-3 rounded-md border border-border bg-background px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">
                      {reg.agentLabel} operating for {reg.seatPreferredName}
                    </p>
                    <p className="font-mono text-[11px] text-muted-foreground">
                      {reg.id} · seat {reg.seatProfileId}
                      {reg.sessionId ? ` · session ${reg.sessionId}` : ""}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <StatusPill tone={reg.status === "active" ? "healthy" : "neutral"}>{reg.status}</StatusPill>
                    <span className="text-muted-foreground">bound by {reg.boundByLabel} · {reg.ageMinAgo}m ago</span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>

        <aside className="space-y-4">
          <section className="rounded-xl border border-border bg-card shadow p-5">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Layers className="h-4 w-4 text-muted-foreground" />
              Context Stack
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">
              How an agent&apos;s persona, scope, and task got resolved this session. Use this to debug why an agent used a
              certain tone, vault, or registration.
            </p>
            <ol className="mt-4 space-y-2 text-sm">
              {data.contextStack.map((layer, index) => (
                <li
                  key={layer.kind}
                  className={`flex items-start gap-3 rounded-md border border-border bg-background px-3 py-2 ${layer.enabled ? "" : "opacity-50"}`}
                >
                  <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-muted text-[10px] font-semibold text-muted-foreground">
                    {index + 1}
                  </span>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      {layerLabel[layer.kind] ?? layer.kind}
                    </p>
                    <p className="mt-0.5 text-sm font-medium text-foreground">{layer.label}</p>
                    {layer.detail && <p className="mt-0.5 text-xs text-muted-foreground">{layer.detail}</p>}
                  </div>
                </li>
              ))}
            </ol>
          </section>

          <section className="rounded-xl border border-border bg-card shadow p-5">
            <h2 className="text-sm font-semibold text-foreground">Policy</h2>
            <ul className="mt-4 space-y-3">
              {data.policy.map((rule) => (
                <li key={rule} className="flex gap-3 text-sm text-muted-foreground">
                  <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                  <span>{rule}</span>
                </li>
              ))}
            </ul>
          </section>

          <section className="rounded-xl border border-border bg-card shadow p-5">
            <h2 className="text-sm font-semibold text-foreground">Evolution</h2>
            <div className="mt-4 space-y-3">
              {data.events.length === 0 ? (
                <p className="text-xs text-muted-foreground">No Crew evolution events have been recorded.</p>
              ) : data.events.map((event) => (
                <div key={event.id} className="border-b border-border pb-3 last:border-0 last:pb-0">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-sm font-medium text-foreground">{event.type}</span>
                    <StatusPill tone="neutral">{event.actor}</StatusPill>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    on <span className="font-medium text-foreground">{event.profile}</span>
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{event.summary}</p>
                  <p className="mt-2 text-[11px] text-muted-foreground">{event.ageMinAgo}m ago</p>
                </div>
              ))}
            </div>
          </section>

          {activeProfile && (
            <section className="rounded-xl border border-border bg-card shadow p-5">
              <h2 className="text-sm font-semibold text-foreground">Operator Brief Preview</h2>
              <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                On session start, the agent receives: &ldquo;You are operating on behalf of crew member{" "}
                <span className="font-medium text-foreground">{activeProfile.preferredName}</span>
                {activeProfile.handle ? ` (@${activeProfile.handle})` : ""}
                {activeProfile.roleSummary ? ` — ${activeProfile.roleSummary}` : ""}. Adapt name, tone, and language
                preferences.&rdquo;
              </p>
            </section>
          )}
        </aside>
      </section>
    </div>
  );
}
