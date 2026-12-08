import { FileText, GitBranch } from "lucide-react";
import { AgentIcon } from "@/components/ui-bits/agent-icon";
import type { SkillCandidateSummary, SkillForgeStat } from "@/lib/dao/control-plane-overview";
import { APP_BASE } from "@/lib/nav";
import { PanelFrame } from "./panel-frame";

export function PanelSkillForge({
  candidate,
  stats
}: {
  candidate: SkillCandidateSummary;
  stats: SkillForgeStat[];
}) {
  return (
    <PanelFrame
      index={5}
      title="Skill Forge"
      viewAllHref={`${APP_BASE}/skills`}
      footer={
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5">
            {candidate ? (
              <>
                <AgentIcon surface={candidate.proposedBySurface} size="sm" className="h-5 w-5" />
                Candidate proposed by {candidate.proposedByDisplayName}
              </>
            ) : (
              "Waiting for the first candidate"
            )}
          </span>
        </div>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-2">
          {stats.slice(0, 4).map((stat) => (
            <div key={stat.label} className="rounded-md border border-border bg-background px-3 py-2">
              <p className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                {stat.label}
              </p>
              <p className="mt-1 text-sm font-semibold text-foreground">{stat.value}</p>
            </div>
          ))}
        </div>
        {candidate ? (
          <>
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Forge Action
              </p>
              <div className="mt-1 flex items-center gap-2">
                <GitBranch className="h-4 w-4 text-muted-foreground" />
                <h4 className="text-base font-semibold text-foreground">{candidate.action}</h4>
              </div>
            </div>
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Candidate Skill
              </p>
              <h4 className="mt-0.5 text-base font-semibold text-foreground">{candidate.name}</h4>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                {candidate.description || candidate.triggerReason}
              </p>
            </div>
            <div className="grid gap-2 text-xs text-muted-foreground">
              <div className="flex items-center justify-between gap-3">
                <span className="inline-flex items-center gap-2">
                  <FileText className="h-3.5 w-3.5" />
                  Signals
                </span>
                <span className="font-medium text-foreground">{candidate.signalCount}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Target</span>
                <span className="font-medium text-foreground">{candidate.targetSkill}</span>
              </div>
            </div>
          </>
        ) : (
          <p className="text-xs text-muted-foreground">
            No skill candidates yet. The forge proposes one after the agent repeats a workflow.
          </p>
        )}
      </div>
    </PanelFrame>
  );
}
