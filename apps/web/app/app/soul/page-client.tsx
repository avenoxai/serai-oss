"use client";

import { Fingerprint, ShieldCheck } from "lucide-react";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { CopyCommand } from "@/components/ui-bits/copy-command";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { EmptyState } from "@/components/ui-bits/empty-state";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatusPill } from "@/components/ui-bits/status-pill";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import type { SoulDashboard } from "@/lib/dao/soul-page";
import { useDashboardQuery } from "@/lib/query/hooks";
import SoulLoading from "./loading";

export function SoulPageClient() {
  const scope = useHubScope();
  const query = useDashboardQuery<SoulDashboard>("soul", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });

  if (!scope.workspaceId) return <PageHeader title="Soul" subtitle="Workspace scope is required." />;
  if (query.isPending) return <SoulLoading />;
  if (query.isError) {
    return (
      <div className="space-y-6">
        <PageHeader title="Soul" subtitle="Optional persona continuity for agents across sessions." />
        <DataStatePanel state={dataStateFromErrorMessage(query.error.message)} />
      </div>
    );
  }

  const { profiles, events, stats, policy } = query.data.data;
  const activeSoul = profiles.find((profile) => profile.status === "active");

  return (
    <div className="space-y-8">
      <PageHeader
        title="Soul"
        subtitle="Optional persona continuity for agents across sessions, compactions, and surfaces."
        actions={<CopyCommand command={'hub soul --name "Agent Soul" --json'} label="CLI only" className="w-72" />}
      />

      <section className="grid gap-3 md:grid-cols-4">
        {stats.map((stat) => (
          <div key={stat.label} className="rounded-xl border border-border bg-card shadow px-4 py-3">
            <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{stat.label}</p>
            <p className="mt-2 text-xl font-semibold text-foreground">{stat.value}</p>
            <p className="mt-1 text-xs text-muted-foreground">{stat.detail}</p>
          </div>
        ))}
      </section>

      <section className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="space-y-4">
          {profiles.length === 0 ? (
            <EmptyState
              title="No Soul profiles yet"
              description="Soul is optional. Profile creation is currently available through the CLI command above."
            />
          ) : (
            profiles.map((profile) => (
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
                        <Fingerprint className="h-5 w-5 text-muted-foreground" />
                        {profile.name}
                      </h2>
                      <p className="mt-2 max-w-3xl text-sm leading-relaxed text-muted-foreground">{profile.summary}</p>
                    </div>
                  </div>
                </div>

                <div className="mt-5 grid gap-4 lg:grid-cols-[minmax(0,1fr)_280px]">
                  <div>
                    {profile.toneTags.length > 0 ? (
                      <>
                        <p className="mb-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Tone Tags</p>
                        <div className="flex flex-wrap gap-2">
                          {profile.toneTags.map((tag) => (
                            <span key={tag} className="rounded-md border border-border bg-background px-2.5 py-1 text-xs text-muted-foreground">
                              {tag}
                            </span>
                          ))}
                        </div>
                      </>
                    ) : null}
                    {profile.appliesTo.length > 0 ? (
                      <>
                        <p className="mt-5 mb-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Applies To</p>
                        <div className="flex flex-wrap gap-2">
                          {profile.appliesTo.map((surface) => (
                            <span key={surface} className="rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground">
                              {surface}
                            </span>
                          ))}
                        </div>
                      </>
                    ) : null}
                  </div>

                  <div className="rounded-md border border-border bg-background p-3 text-xs">
                    <div className="flex items-center gap-2 text-foreground">
                      <ShieldCheck className="h-4 w-4" />
                      <span className="font-medium">Injection Contract</span>
                    </div>
                    <dl className="mt-3 space-y-2 text-muted-foreground">
                      <div className="flex items-center justify-between gap-3">
                        <dt>Visibility</dt>
                        <dd className="font-medium text-foreground">{profile.visibility}</dd>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <dt>Updated</dt>
                        <dd className="font-medium text-foreground">
                          {profile.updatedMinAgo > 0 ? `${profile.updatedMinAgo}m ago` : "just now"}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <dt>Transfer</dt>
                        <dd className="font-medium text-foreground">cross-agent</dd>
                      </div>
                    </dl>
                  </div>
                </div>
              </article>
            ))
          )}
        </div>

        <aside className="space-y-4">
          <section className="rounded-xl border border-border bg-card shadow p-5">
            <h2 className="text-sm font-semibold text-foreground">Policy</h2>
            <ul className="mt-4 space-y-3">
              {policy.map((rule) => (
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
              {events.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No evolution events yet. Agents propose them with receipts attached.
                </p>
              ) : (
                events.map((event) => (
                  <div key={event.id} className="border-b border-border pb-3 last:border-0 last:pb-0">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-sm font-medium text-foreground">{event.type}</span>
                      <StatusPill tone="neutral">{event.actor}</StatusPill>
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{event.summary}</p>
                    <p className="mt-2 text-[11px] text-muted-foreground">
                      {event.ageMinAgo > 0 ? `${event.ageMinAgo}m ago` : "just now"}
                    </p>
                  </div>
                ))
              )}
            </div>
          </section>

          {activeSoul && (
            <section className="rounded-xl border border-border bg-card shadow p-5">
              <h2 className="text-sm font-semibold text-foreground">Context Injection</h2>
              <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                `{activeSoul.name}` is included in the context bundle when the lifecycle asks for session start,
                compaction recovery, or manual refresh.
              </p>
            </section>
          )}
        </aside>
      </section>
    </div>
  );
}
