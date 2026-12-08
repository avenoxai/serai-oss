"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { Archive, CheckCircle2, FileText, GitMerge, Inbox, RotateCcw, ShieldCheck, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { LifecycleStepper } from "@/components/ui-bits/lifecycle-stepper";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatusPill, type StatusPillTone } from "@/components/ui-bits/status-pill";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";
import type { SkillDashboardData, SkillMutationResult } from "@/lib/dao/skills";
import { useDashboardQuery } from "@/lib/query/hooks";
import { hubKeys } from "@/lib/query/keys";
import { scopeKeyOf } from "@/lib/scope-key";
import { isDashboardCuratableOrigin } from "@/lib/skill-curation-origin";

type SkillsClientProps = {
  initialData: SkillDashboardData;
  initialError?: string;
};

type ScopedSkillData = { scopeKey: string; data: SkillDashboardData };

type PendingAction = "curation" | "dismiss" | "skill-action" | "improvement" | null;
type ImprovementStatusFilter = "open" | "in-progress" | "resolved" | "dismissed";

function skillTone(status: string) {
  if (status === "candidate" || status === "draft" || status === "testing") return "pending";
  if (status === "active" || status === "approved") return "healthy";
  return "neutral";
}

// D6 dual-locality: a compact audience label so the operator can tell a mirrored-local skill
// (origin imported + seat-private, visible to one seat) from a hub-native shared/workspace skill.
function audienceLabel(audience: string): string {
  switch (audience) {
    case "seat-private": return "seat-private";
    case "seat-crew": return "crew-shared";
    case "project-shared": return "project-shared";
    case "workspace-shared": return "workspace-shared";
    default: return audience;
  }
}

function audienceTone(audience: string): StatusPillTone {
  // Personal audiences (seat-private / seat-crew) read as neutral; anything shared beyond the seat
  // is surfaced as pending so a broadly-visible skill stands out from a private mirror.
  return audience === "seat-private" || audience === "seat-crew" ? "neutral" : "pending";
}

function actionTone(action: string) {
  if (action === "update-existing-skill") return "healthy";
  if (action === "record-no-skill") return "neutral";
  return "pending";
}

function improvementTone(status: string): StatusPillTone {
  if (status === "open" || status === "in-progress") return "pending";
  if (status === "resolved") return "healthy";
  if (status === "dismissed") return "neutral";
  return "neutral";
}

function verificationTone(result: string | undefined): StatusPillTone {
  if (result === "passed") return "healthy";
  if (result === "failed") return "pending";
  if (result === "pending-outcome-window") return "pending";
  return "neutral";
}

function runTimestamp(value: string | undefined): string {
  if (!value) return "never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "unknown";
  return new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "UTC"
  }).format(date);
}

/** D9 adoption rates render null as an honest "no evidence yet", never a fake 0%. */
function adoptionRate(value: number | null | undefined): string {
  return typeof value === "number" ? `${(value * 100).toFixed(1)}%` : "no evidence yet";
}

function attributionLabel(value: string | undefined): string {
  return value ? value.replaceAll("-", "+") : "unknown";
}

// Must equal @serai/core's DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER (packages/core/src/fleet-lanes.ts) —
// inlined because this is a client component and must not pull @serai/core into the browser
// bundle; apps/web/test/skills-dao.test.ts pins the two literals together.
const disabledGardener: SkillDashboardData["gardener"] = {
  enabled: false,
  intervalHours: 168,
  maxRecommendations: 25,
  repairAdapter: "codex/gpt-6-astra/high"
};

const neverRunGardener: SkillDashboardData["gardenerRun"] = {
  hasRun: false,
  recommendationCount: 0,
  candidateRecommendationCount: 0,
  reactivatedRecommendationCount: 0
};

const noSkillEffectiveness: SkillDashboardData["skills"][number]["effectiveness"] = {
  hasOutcomeData: false,
  outcomes: {
    helped: 0,
    neutral: 0,
    misled: 0,
    stale: 0
  },
  evidence: []
};

async function readMutation(response: Response): Promise<SkillMutationResult<unknown>> {
  return (await response.json()) as SkillMutationResult<unknown>;
}

function SkillsSkeleton() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Skill Forge" subtitle="Loading skills…" />
      <CardGridSkeleton count={4} />
    </SurfacePageSkeleton>
  );
}

function SkillsStatsGrid({ stats }: { stats: SkillDashboardData["stats"] }) {
  return (
    <section className="grid gap-3 md:grid-cols-4">
      {stats.map((stat) => (
        <div key={stat.label} className="rounded-xl border border-border bg-card shadow px-4 py-3">
          <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{stat.label}</p>
          <p className="mt-2 text-xl font-semibold text-foreground">{stat.value}</p>
          <p className="mt-1 text-xs text-muted-foreground">{stat.detail}</p>
        </div>
      ))}
    </section>
  );
}

type SkillCardProps = {
  skill: SkillDashboardData["skills"][number];
  busy: boolean;
  onNotice: (notice: string) => void;
  onMutateSkill: (skillId: string, action: "approve" | "archive" | "restore") => void;
};

function SkillCard({ skill, busy, onNotice, onMutateSkill }: SkillCardProps) {
  const effectiveness = skill.effectiveness ?? noSkillEffectiveness;
  return (
    <article className="rounded-xl border border-border bg-card shadow p-5">
      <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={skillTone(skill.status)}>{skill.status}</StatusPill>
            <StatusPill tone="neutral">{skill.origin}</StatusPill>
            <StatusPill tone={audienceTone(skill.audience)}>{audienceLabel(skill.audience)}</StatusPill>
            <span className="text-xs text-muted-foreground">confidence {Math.round(skill.confidence * 100)}%</span>
          </div>
          <div>
            <h2 className="text-lg font-semibold text-foreground">{skill.name}</h2>
            <p className="mt-1 max-w-2xl text-sm leading-relaxed text-muted-foreground">{skill.description}</p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => onNotice(`${skill.name}: ${skill.receipts.length} receipts, ${skill.signals.length} signals.`)}
          >
            <FileText className="h-4 w-4" />
            Evidence
          </Button>
          {isDashboardCuratableOrigin(skill.origin) && (
            <>
              <Button variant="outline" size="sm" disabled={busy || skill.status === "active"} onClick={() => onMutateSkill(skill.id, "approve")}>
                <CheckCircle2 className="h-4 w-4" />
                Approve
              </Button>
              {skill.status === "archived" ? (
                <Button variant="outline" size="sm" disabled={busy} onClick={() => onMutateSkill(skill.id, "restore")}>
                  <RotateCcw className="h-4 w-4" />
                  Restore
                </Button>
              ) : (
                <Button variant="outline" size="sm" disabled={busy} onClick={() => onMutateSkill(skill.id, "archive")}>
                  <Archive className="h-4 w-4" />
                  Archive
                </Button>
              )}
            </>
          )}
          {skill.origin !== "human" && !isDashboardCuratableOrigin(skill.origin) && (
            <p className="max-w-52 text-xs leading-relaxed text-muted-foreground">
              Activation requires an admin through the <code>hub_install_skill</code> MCP tool.
            </p>
          )}
        </div>
      </div>

      <div className="mt-5 grid gap-4 lg:grid-cols-[minmax(0,1fr)_280px]">
        <div>
          <p className="mb-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Lifecycle</p>
          <LifecycleStepper steps={skill.lifecycle} />
        </div>
        <div className="rounded-md border border-border bg-background p-3 text-xs">
          <div className="flex items-center gap-2 text-foreground">
            <ShieldCheck className="h-4 w-4" />
            <span className="font-medium">{skill.action}</span>
          </div>
          <dl className="mt-3 space-y-2 text-muted-foreground">
            <div className="flex items-center justify-between gap-3">
              <dt>Target</dt>
              <dd className="max-w-[150px] truncate font-medium text-foreground">{skill.targetSkill}</dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt>Receipts</dt>
              <dd className="font-medium text-foreground">{skill.receipts.length}</dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt>Support files</dt>
              <dd className="font-medium text-foreground">{skill.supportFiles.length}</dd>
            </div>
          </dl>
          <div className="mt-3 border-t border-border pt-3">
            <p className="font-medium text-foreground">Effectiveness</p>
            {effectiveness.hasOutcomeData ? (
              <>
                <div className="mt-2 flex items-center justify-between gap-3 text-muted-foreground">
                  <span>Score</span>
                  <span className="font-medium text-foreground">
                    {Math.round((effectiveness.score ?? 0) * 100)}%
                  </span>
                </div>
                {effectiveness.lastOutcomeAge && (
                  <div className="mt-1 flex items-center justify-between gap-3 text-muted-foreground">
                    <span>Last outcome</span>
                    <span className="font-medium text-foreground">{effectiveness.lastOutcomeAge}</span>
                  </div>
                )}
              </>
            ) : (
              <p className="mt-2 text-muted-foreground">no outcome data yet</p>
            )}
            <div className="mt-2 grid grid-cols-4 gap-1 text-center text-[11px] text-muted-foreground">
              <div>
                <p className="font-medium text-foreground">{effectiveness.outcomes.helped}</p>
                <p>helped</p>
              </div>
              <div>
                <p className="font-medium text-foreground">{effectiveness.outcomes.neutral}</p>
                <p>neutral</p>
              </div>
              <div>
                <p className="font-medium text-foreground">{effectiveness.outcomes.misled}</p>
                <p>misled</p>
              </div>
              <div>
                <p className="font-medium text-foreground">{effectiveness.outcomes.stale}</p>
                <p>stale</p>
              </div>
            </div>
            {effectiveness.evidence.length > 0 && (
              <div className="mt-2 space-y-1">
                {effectiveness.evidence.slice(-3).map((entry, index) => (
                  <p key={`${skill.id}-outcome-${index}`} className="line-clamp-2 text-muted-foreground">
                    <span className="font-medium text-foreground">{entry.outcome}</span>
                    {entry.note ? `: ${entry.note}` : ""}
                  </p>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}

function ForgeRulesSection({ rules }: { rules: string[] }) {
  return (
    <section className="rounded-xl border border-border bg-card shadow p-5">
      <h2 className="text-sm font-semibold text-foreground">Forge Rules</h2>
      <ul className="mt-4 space-y-3">
        {rules.map((rule) => (
          <li key={rule} className="flex gap-3 text-sm text-muted-foreground">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
            <span>{rule}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function GardenerRunSection({ gardenerRun }: { gardenerRun: SkillDashboardData["gardenerRun"] }) {
  return (
    <section className="rounded-xl border border-border bg-card shadow p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-foreground">Gardener Run</h2>
        <StatusPill tone={gardenerRun.hasRun ? "neutral" : "pending"}>
          {gardenerRun.hasRun ? gardenerRun.status ?? "recorded" : "never"}
        </StatusPill>
      </div>
      {gardenerRun.hasRun ? (
        <dl className="mt-4 space-y-2 text-xs text-muted-foreground">
          <div className="flex items-center justify-between gap-3">
            <dt>Last run</dt>
            <dd className="font-medium text-foreground">{runTimestamp(gardenerRun.lastRunAt)}</dd>
          </div>
          <div className="flex items-center justify-between gap-3">
            <dt>Recommendations</dt>
            <dd className="font-medium text-foreground">{gardenerRun.recommendationCount}</dd>
          </div>
          <div className="flex items-center justify-between gap-3">
            <dt>Candidate rows</dt>
            <dd className="font-medium text-foreground">{gardenerRun.candidateRecommendationCount}</dd>
          </div>
          <div className="flex items-center justify-between gap-3">
            <dt>Reactivated</dt>
            <dd className="font-medium text-foreground">{gardenerRun.reactivatedRecommendationCount}</dd>
          </div>
          <div className="border-t border-border pt-2">
            <dt>Delegated repair task</dt>
            <dd className="mt-1 font-medium text-foreground">
              {gardenerRun.delegatedTask
                ? `${gardenerRun.delegatedTask.id} · ${gardenerRun.delegatedTask.status}`
                : "no delegated task"}
            </dd>
          </div>
        </dl>
      ) : (
        <p className="mt-4 text-sm text-muted-foreground">gardener has never run</p>
      )}
    </section>
  );
}

function SkillAdoptionSection({ skillAdoption }: { skillAdoption: NonNullable<SkillDashboardData["skillAdoption"]> }) {
  const currentData = { skillAdoption };
  return (
    <section className="rounded-xl border border-border bg-card shadow p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-foreground">Skill Adoption</h2>
        <StatusPill tone={currentData.skillAdoption.funnel.status === "scored" ? "neutral" : "pending"}>
          {currentData.skillAdoption.windowDays}d
        </StatusPill>
      </div>
      {currentData.skillAdoption.windowCoverage.truncated && (
        <p className="mt-2 text-xs text-muted-foreground">
          evidence window capped at {currentData.skillAdoption.windowCoverage.hookEvents.cap} events — older
          activity is not counted
        </p>
      )}
      <dl className="mt-4 space-y-2 text-xs text-muted-foreground">
        <div className="flex items-center justify-between gap-3">
          <dt>Hint acceptance</dt>
          <dd className="font-medium text-foreground">
            {adoptionRate(currentData.skillAdoption.funnel.total.acceptanceRate)}
            {currentData.skillAdoption.funnel.total.offered
              ? ` (${currentData.skillAdoption.funnel.total.loaded}/${currentData.skillAdoption.funnel.total.offered} offers)`
              : ""}
            {currentData.skillAdoption.funnel.sessionlessOffers.ledger ||
            currentData.skillAdoption.funnel.sessionlessOffers.hookFallback ? (
              <span className="block text-[11px] font-normal text-muted-foreground">
                sessionless offers excluded: {currentData.skillAdoption.funnel.sessionlessOffers.ledger} ledger,{" "}
                {currentData.skillAdoption.funnel.sessionlessOffers.hookFallback} hook-fallback
              </span>
            ) : null}
          </dd>
        </div>
        <div className="flex items-center justify-between gap-3">
          <dt>Hint delivery survival</dt>
          <dd className="text-right font-medium text-foreground">
            <span>
              {adoptionRate(currentData.skillAdoption.deliverySurvival.survivalRate)}
              {currentData.skillAdoption.deliverySurvival.selected
                ? ` (${currentData.skillAdoption.deliverySurvival.delivered}/${currentData.skillAdoption.deliverySurvival.selected} selected)`
                : ""}
            </span>
            {currentData.skillAdoption.deliverySurvival.unknownLegacyOfferEvents ? (
              <span className="block text-[11px] font-normal text-muted-foreground">
                {currentData.skillAdoption.deliverySurvival.unknownLegacyOfferEvents} legacy offer events unclassified
              </span>
            ) : null}
          </dd>
        </div>
        <div className="flex items-center justify-between gap-3">
          <dt>Loaded → applied</dt>
          <dd className="text-right font-medium text-foreground">
            {adoptionRate(currentData.skillAdoption.lifecycleCoverage.loadedToAppliedRate)}
            {currentData.skillAdoption.lifecycleCoverage.loadedCheckpoints
              ? ` (${currentData.skillAdoption.lifecycleCoverage.appliedAfterLoadCheckpoints}/${currentData.skillAdoption.lifecycleCoverage.loadedCheckpoints} session-skill checkpoints)`
              : ""}
          </dd>
        </div>
        <div className="flex items-center justify-between gap-3">
          <dt>Applied → rated</dt>
          <dd className="text-right font-medium text-foreground">
            <span>
              {adoptionRate(currentData.skillAdoption.lifecycleCoverage.appliedToRatedRate)}
              {currentData.skillAdoption.lifecycleCoverage.appliedCheckpoints
                ? ` (${currentData.skillAdoption.lifecycleCoverage.ratedAfterApplicationCheckpoints}/${currentData.skillAdoption.lifecycleCoverage.appliedCheckpoints} session-skill checkpoints)`
                : ""}
            </span>
            {currentData.skillAdoption.lifecycleCoverage.sessionless.ratingEvents ? (
              <span className="block text-[11px] font-normal text-muted-foreground">
                {currentData.skillAdoption.lifecycleCoverage.sessionless.ratingEvents} sessionless rating events excluded
              </span>
            ) : null}
          </dd>
        </div>
        <div className="flex items-center justify-between gap-3">
          <dt>Outcome coverage</dt>
          <dd className="font-medium text-foreground">
            {adoptionRate(currentData.skillAdoption.outcomeCoverage.total.coverageRate)}
            {currentData.skillAdoption.outcomeCoverage.total.loadedSkillCount
              ? ` (${currentData.skillAdoption.outcomeCoverage.total.ratedSkillCount}/${currentData.skillAdoption.outcomeCoverage.total.loadedSkillCount} loaded skills)`
              : ""}
          </dd>
        </div>
        <div className="flex items-center justify-between gap-3">
          <dt>Closeout compliance</dt>
          <dd className="text-right font-medium text-foreground">
            <span>
              {adoptionRate(currentData.skillAdoption.closeoutCompliance.complianceRate)}
              {currentData.skillAdoption.closeoutCompliance.eligibleSessions
                ? ` (${currentData.skillAdoption.closeoutCompliance.compliantSessions}/${currentData.skillAdoption.closeoutCompliance.eligibleSessions} sessions)`
                : ""}
            </span>
            {currentData.skillAdoption.closeoutCompliance.eligibleSessions ? (
              <span className="block text-[11px] font-normal text-muted-foreground">
                {currentData.skillAdoption.closeoutCompliance.compliantViaOutcome} outcome /{" "}
                {currentData.skillAdoption.closeoutCompliance.compliantViaNoSkill} no-skill ·{" "}
                {attributionLabel(currentData.skillAdoption.closeoutCompliance.attribution.noSkill)}
              </span>
            ) : null}
            {currentData.skillAdoption.closeoutCompliance.sessionlessEligible ? (
              <span className="block text-[11px] font-normal text-muted-foreground">
                {currentData.skillAdoption.closeoutCompliance.sessionlessEligible} sessionless Stop rows excluded
              </span>
            ) : null}
            {currentData.skillAdoption.closeoutCompliance.sessionlessNoSkillCloseouts ? (
              <span className="block text-[11px] font-normal text-muted-foreground">
                {currentData.skillAdoption.closeoutCompliance.sessionlessNoSkillCloseouts} sessionless no-skill closeouts excluded
              </span>
            ) : null}
          </dd>
        </div>
        <div className="flex items-center justify-between gap-3">
          <dt>Update vs create</dt>
          <dd className="font-medium text-foreground">
            {currentData.skillAdoption.forgeActivity.status === "scored"
              ? `${currentData.skillAdoption.forgeActivity.updateActions}:${currentData.skillAdoption.forgeActivity.createActions}`
              : "no evidence yet"}
          </dd>
        </div>
        <div className="flex items-center justify-between gap-3">
          <dt>Reuse after change</dt>
          <dd className="font-medium text-foreground">
            {currentData.skillAdoption.reuseAfterChange.status === "scored"
              ? `${adoptionRate(currentData.skillAdoption.reuseAfterChange.reuseRate)} (${currentData.skillAdoption.reuseAfterChange.reusedSkills}/${currentData.skillAdoption.reuseAfterChange.changedSkills} changed skills)`
              : "insufficient data"}
          </dd>
        </div>
      </dl>
      {currentData.skillAdoption.leaderboards.mostIgnored.length > 0 && (
        <div className="mt-4 border-t border-border pt-3">
          <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Most ignored</p>
          <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
            {currentData.skillAdoption.leaderboards.mostIgnored.slice(0, 3).map((entry) => (
              <li key={entry.slug} className="flex items-center justify-between gap-3">
                <span className="truncate">{entry.name}</span>
                <span className="shrink-0 font-medium text-foreground">
                  {entry.ignored}/{entry.offered} ignored
                  {entry.undecided ? ` · ${entry.undecided} pending` : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {currentData.skillAdoption.leaderboards.bestHelped.length > 0 && (
        <div className="mt-4 border-t border-border pt-3">
          <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Best helped</p>
          <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
            {currentData.skillAdoption.leaderboards.bestHelped.slice(0, 3).map((entry) => (
              <li key={entry.skillId} className="flex items-center justify-between gap-3">
                <span className="truncate">{entry.name}</span>
                <span className="shrink-0 font-medium text-foreground">
                  {adoptionRate(entry.effectivenessScore)} · {entry.outcomes.helped} helped
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {currentData.skillAdoption.funnel.status !== "scored" && (
        <p className="mt-4 text-sm text-muted-foreground">
          No hint offers recorded in this window yet — adoption evidence accrues as agents work.
        </p>
      )}
    </section>
  );
}

type SkillSignalsSectionProps = {
  skillImprovementInbox: NonNullable<SkillDashboardData["skillImprovementInbox"]>;
  improvementStatusFilter: ImprovementStatusFilter;
  onSetFilter: (filter: ImprovementStatusFilter) => void;
  busy: boolean;
  onDecideImprovement: (improvementId: string, resolution: "resolved" | "dismissed") => void;
};

function SkillSignalsSection({
  skillImprovementInbox,
  improvementStatusFilter,
  onSetFilter,
  busy,
  onDecideImprovement
}: SkillSignalsSectionProps) {
  const skillImprovements = skillImprovementInbox.filter((item) => item.status === improvementStatusFilter);
  const openImprovementCount = skillImprovementInbox.filter((item) => item.status === "open" || item.status === "in-progress").length;

  return (
    <section className="rounded-xl border border-border bg-card shadow p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-foreground">Skill Signals</h2>
        <StatusPill tone={openImprovementCount ? "pending" : "neutral"}>{openImprovementCount}</StatusPill>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2">
        {(["open", "in-progress", "resolved", "dismissed"] as const).map((status) => (
          <Button
            key={status}
            type="button"
            variant={improvementStatusFilter === status ? "default" : "outline"}
            size="sm"
            className="h-8 justify-center"
            onClick={() => onSetFilter(status)}
          >
            {status}
          </Button>
        ))}
      </div>
      <div className="mt-4 space-y-3">
        {skillImprovements.length ? (
          skillImprovements.map((improvement) => (
            <div key={improvement.id} className="border-b border-border pb-3 last:border-0 last:pb-0">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <Inbox className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <span className="truncate text-sm font-medium text-foreground">{improvement.skillName}</span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {improvement.clusterId && (
                      <StatusPill tone="pending">Forge proposal</StatusPill>
                    )}
                    {improvement.sourceKinds.slice(0, 3).map((kind, index) => (
                      <StatusPill key={`${improvement.id}-${kind}-${index}`} tone="neutral">{kind}</StatusPill>
                    ))}
                  </div>
                </div>
                <StatusPill tone={improvementTone(improvement.status)}>{improvement.status}</StatusPill>
              </div>
              {improvement.sources.length > 0 && (
                <div className="mt-2 space-y-2">
                  {improvement.sources.map((source, index) => (
                    <div key={`${improvement.id}-source-${index}`} className="rounded-md border border-border bg-background p-2 text-xs">
                      <div className="flex items-start justify-between gap-2">
                        <p className="min-w-0 leading-relaxed text-muted-foreground">
                          <span className="font-medium text-foreground">{source.kind}</span>: {source.detail}
                        </p>
                        {source.verification && (
                          <StatusPill tone={verificationTone(source.verification.result)}>
                            {source.verification.result}
                          </StatusPill>
                        )}
                      </div>
                      {source.evidence && (
                        <p className="mt-1 break-words text-muted-foreground">
                          Evidence: <span className="text-foreground">{source.evidence}</span>
                        </p>
                      )}
                      {source.verification && (
                        <p className="mt-1 text-muted-foreground">
                          Verification: <span className="text-foreground">{source.verification.detail}</span>
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {improvement.dismissReason && (
                <p className="mt-2 text-xs text-muted-foreground">
                  Reason: <span className="text-foreground">{improvement.dismissReason}</span>
                </p>
              )}
              {(improvement.status === "open" || improvement.status === "in-progress") && (
                <div className="mt-3 grid grid-cols-2 gap-2">
                  {improvement.clusterId ? (
                    <div className="flex items-center text-xs text-muted-foreground">
                      Author or link a skill first
                    </div>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => onDecideImprovement(improvement.id, "resolved")}
                    >
                      <CheckCircle2 className="h-4 w-4" />
                      Resolve
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => onDecideImprovement(improvement.id, "dismissed")}
                  >
                    <XCircle className="h-4 w-4" />
                    Dismiss
                  </Button>
                </div>
              )}
            </div>
          ))
        ) : (
          <p className="text-sm text-muted-foreground">No {improvementStatusFilter} signals</p>
        )}
      </div>
    </section>
  );
}

type SkillClustersSectionProps = {
  clusters: SkillDashboardData["forgeClusters"];
  busy: boolean;
  onDismiss: (recommendationId: string) => void;
};

function SkillClustersSection({ clusters, busy, onDismiss }: SkillClustersSectionProps) {
  const activeClusterCount = clusters.filter((cluster) => !cluster.dismissed).length;

  return (
    <section className="rounded-xl border border-border bg-card shadow p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-foreground">Clusters</h2>
        <StatusPill tone={clusters.some((cluster) => !cluster.dismissed) ? "pending" : "neutral"}>
          {activeClusterCount}
        </StatusPill>
      </div>
      <div className="mt-4 space-y-3">
        {clusters.length ? (
          clusters.map((cluster) => (
            <div key={cluster.id} className="border-b border-border pb-3 last:border-0 last:pb-0">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <GitMerge className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <span className="truncate text-sm font-medium text-foreground">
                      {cluster.candidateName ?? cluster.recommendedAction}
                    </span>
                  </div>
                  {cluster.description && (
                    <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{cluster.description}</p>
                  )}
                </div>
                <StatusPill tone={cluster.dismissed ? "neutral" : actionTone(cluster.recommendedAction)}>
                  {cluster.dismissed ? "dismissed" : `${Math.round(cluster.confidence * 100)}%`}
                </StatusPill>
              </div>
              <dl className="mt-2 grid grid-cols-3 gap-2 text-xs text-muted-foreground">
                <div>
                  <dt>Observations</dt>
                  <dd className="mt-1 font-medium text-foreground">{cluster.observationCount}</dd>
                </div>
                <div>
                  <dt>Sessions</dt>
                  <dd className="mt-1 font-medium text-foreground">{cluster.sessionCount}</dd>
                </div>
                <div>
                  <dt>Signals</dt>
                  <dd className="mt-1 font-medium text-foreground">{cluster.signals.length}</dd>
                </div>
              </dl>
              {!cluster.dismissed && (
                <Button
                  className="mt-3 h-8 w-full"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => onDismiss(cluster.id)}
                >
                  <XCircle className="h-4 w-4" />
                  Dismiss
                </Button>
              )}
            </div>
          ))
        ) : (
          <p className="text-sm text-muted-foreground">No clusters</p>
        )}
      </div>
    </section>
  );
}

function CurationSection({ curationActions }: { curationActions: SkillDashboardData["curationActions"] }) {
  return (
    <section className="rounded-xl border border-border bg-card shadow p-5">
      <h2 className="text-sm font-semibold text-foreground">Curation</h2>
      <div className="mt-4 space-y-3">
        {curationActions.map((item) => (
          <div key={`${item.skill}-${item.action}`} className="border-b border-border pb-3 last:border-0 last:pb-0">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-medium text-foreground">{item.skill}</span>
              <StatusPill tone={item.action === "keep" ? "healthy" : "pending"}>{item.action}</StatusPill>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{item.reason}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

export function SkillsClient({ initialData, initialError }: SkillsClientProps) {
  const scope = useHubScope();
  const queryClient = useQueryClient();
  const scopeKey = scopeKeyOf(scope.workspaceId, scope.projectId);
  // Subscribe to the shared dashboard query so an external hub-sync invalidate (a skill changed by
  // another agent/session) actually refreshes the visible list — previously the invalidate() below
  // was inert because nothing here consumed the query.
  const query = useDashboardQuery<SkillDashboardData>(
    "skills",
    { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId }
  );
  const [data, setData] = useState<ScopedSkillData | null>(
    initialData ? { scopeKey, data: initialData } : null
  );
  const [notice, setNotice] = useState(initialError ?? "");
  const [pendingAction, setPendingAction] = useState<PendingAction>(null);
  const [improvementStatusFilter, setImprovementStatusFilter] = useState<ImprovementStatusFilter>("open");
  const [isPending, startTransition] = useTransition();
  // Latest scope, readable inside an in-flight mutation closure so a response that lands after a
  // workspace switch is dropped rather than applied to the scope now on screen.
  const scopeKeyRef = useRef(scopeKey);
  useEffect(() => {
    scopeKeyRef.current = scopeKey;
  }, [scopeKey]);

  // Auto-dismiss the status notice so a stale "recorded"/"dismissed" line never lingers.
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  // Clear the local shadow on scope change so the cross-scope transition shows the skeleton instead
  // of the previous workspace's skills until the re-keyed query resolves.
  useEffect(() => {
    setData(null);
  }, [scope.workspaceId, scope.projectId]);

  // Land query data (initial load, hub-sync invalidation, mutation-triggered refetch) into the
  // scoped shadow. Do NOT clear the notice here — a mutation's invalidate() refetch resolves into
  // this effect and would wipe the success notice the mutation just set (the 5s timer dismisses it).
  useEffect(() => {
    if (!query.data?.data) return;
    setData({ scopeKey, data: query.data.data });
  }, [query.data, scopeKey]);

  const currentData = data?.scopeKey === scopeKey ? data.data : (query.data?.data ?? null);

  function mutate(path: string, body: Record<string, unknown>, action: PendingAction, success: string) {
    setPendingAction(action);
    setNotice("");
    startTransition(async () => {
      try {
        const response = await fetch(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        });
        const result = await readMutation(response);
        if (result.kind === "error") {
          setNotice(result.message);
          return;
        }
        // Apply the fresh dashboard the mutation returned (unless the user switched scope mid-flight),
        // then ask the shared query to refetch so hub-sync and any other consumers stay coherent.
        if (scopeKeyRef.current === scopeKey) {
          setData({ scopeKey, data: result.dashboard });
        }
        void queryClient.invalidateQueries({
          queryKey: hubKeys.dashboard(
            { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId },
            "skills"
          )
        });
        setNotice(success);
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "Request failed.");
      } finally {
        setPendingAction(null);
      }
    });
  }

  if (!currentData) {
    return <SkillsSkeleton />;
  }

  const busy = isPending || pendingAction !== null;
  // Mutation bodies are scoped to the data currently on screen.
  const mutationScope = { workspaceId: currentData.workspaceId, projectId: currentData.projectId };
  const skillImprovementInbox = currentData.skillImprovementInbox ?? currentData.skillImprovements;
  const gardener = currentData.gardener ?? disabledGardener;
  const gardenerRun = currentData.gardenerRun ?? neverRunGardener;

  function mutateSkill(skillId: string, action: "approve" | "archive" | "restore") {
    mutate(
      "/api/skills/actions",
      { ...mutationScope, skillId, action },
      "skill-action",
      `Skill ${action} recorded.`
    );
  }

  function decideImprovement(improvementId: string, resolution: "resolved" | "dismissed") {
    const reason = resolution === "dismissed"
      ? window.prompt("Dismiss reason")
      : undefined;
    if (resolution === "dismissed" && !reason?.trim()) {
      setNotice("Dismissal requires a reason.");
      return;
    }
    mutate(
      `/api/skills/improvements/${encodeURIComponent(improvementId)}/decision`,
      { ...mutationScope, resolution, reason: reason?.trim() },
      "improvement",
      resolution === "resolved" ? "Improvement resolved." : "Improvement dismissed."
    );
  }

  return (
    <div className="space-y-8">
      <PageHeader
        title="Skill Forge"
        subtitle={`${currentData.workspaceName}${currentData.projectName ? ` / ${currentData.projectName}` : ""} · ${currentData.source}`}
        actions={
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() =>
              mutate(
                "/api/skills/curation",
                mutationScope,
                "curation",
                "Curation plan recorded."
              )
            }
          >
            <Archive className="h-4 w-4" />
            {pendingAction === "curation" ? "Planning" : "Curation Plan"}
          </Button>
        }
      />

      {notice && (
        <div className="rounded-xl border border-border bg-card shadow px-4 py-3 text-sm text-muted-foreground">
          {notice}
        </div>
      )}

      {!gardener.enabled && (
        <div className="rounded-md border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
          Gardener is disabled for this workspace.{" "}
          <Link className="font-medium text-foreground underline-offset-4 hover:underline" href="/settings">
            Open settings
          </Link>
        </div>
      )}

      <SkillsStatsGrid stats={currentData.stats} />

      <section className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="space-y-4">
          {currentData.skills.map((skill) => (
            <SkillCard
              key={skill.id}
              skill={skill}
              busy={busy}
              onNotice={setNotice}
              onMutateSkill={mutateSkill}
            />
          ))}
        </div>

        <aside className="space-y-4">
          <ForgeRulesSection rules={currentData.rules} />

          <GardenerRunSection gardenerRun={gardenerRun} />

          {currentData.skillAdoption ? (
            <SkillAdoptionSection skillAdoption={currentData.skillAdoption} />
          ) : null}

          <SkillSignalsSection
            skillImprovementInbox={skillImprovementInbox}
            improvementStatusFilter={improvementStatusFilter}
            onSetFilter={setImprovementStatusFilter}
            busy={busy}
            onDecideImprovement={decideImprovement}
          />

          <SkillClustersSection
            clusters={currentData.forgeClusters}
            busy={busy}
            onDismiss={(recommendationId) =>
              mutate(
                "/api/skills/dismiss",
                { ...mutationScope, recommendationId, reason: "ignored-dashboard" },
                "dismiss",
                "Recommendation dismissed."
              )
            }
          />

          <CurationSection curationActions={currentData.curationActions} />
        </aside>
      </section>
    </div>
  );
}
