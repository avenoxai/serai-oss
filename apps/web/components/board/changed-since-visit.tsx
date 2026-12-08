"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowRight, CheckCircle2, FileCheck2, GitCommitHorizontal, HeartPulse, OctagonX, ShieldQuestion } from "lucide-react";
import {
  boardCursorKey,
  changesSinceCursor,
  formatBoardDuration,
  formatBoardTimestamp,
  type BoardChange,
  type BoardScope
} from "./model";
import { ZoneEmpty } from "./zone-empty";

const KIND_STYLES: Record<BoardChange["kind"], string> = {
  completed: "border-emerald-200 bg-emerald-50/80 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-100",
  failed: "border-rose-200 bg-rose-50/80 text-rose-900 dark:border-rose-900/60 dark:bg-rose-950/30 dark:text-rose-100",
  stuck: "border-amber-200 bg-amber-50/80 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-100",
  decision: "border-sky-200 bg-sky-50/80 text-sky-900 dark:border-sky-900/60 dark:bg-sky-950/30 dark:text-sky-100",
  artifact: "border-violet-200 bg-violet-50/80 text-violet-900 dark:border-violet-900/60 dark:bg-violet-950/30 dark:text-violet-100",
  "health-regression": "border-rose-200 bg-rose-50/80 text-rose-900 dark:border-rose-900/60 dark:bg-rose-950/30 dark:text-rose-100",
  "health-recovery": "border-emerald-200 bg-emerald-50/80 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-100",
  "human-gate": "border-orange-200 bg-orange-50/80 text-orange-900 dark:border-orange-900/60 dark:bg-orange-950/30 dark:text-orange-100"
};

function ChangeIcon({ kind }: { kind: BoardChange["kind"] }) {
  const Icon = kind === "completed" ? CheckCircle2
    : kind === "failed" || kind === "stuck" ? OctagonX
      : kind === "artifact" ? FileCheck2
        : kind === "human-gate" ? ShieldQuestion
          : kind.startsWith("health-") ? HeartPulse
            : GitCommitHorizontal;
  return <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />;
}

export function ChangedSinceVisit({
  actorId,
  scope,
  generatedAt,
  changes
}: {
  actorId: string;
  scope: BoardScope;
  generatedAt: string;
  changes: BoardChange[];
}) {
  const [cursor, setCursor] = useState<string | null>(null);
  const storageKey = useMemo(() => boardCursorKey(scope, actorId), [actorId, scope.projectId, scope.workspaceId]);

  useEffect(() => {
    try {
      setCursor(window.localStorage.getItem(storageKey));
      window.localStorage.setItem(storageKey, generatedAt);
    } catch {
      // Storage can be unavailable in hardened browsers. The first-visit 24h window remains honest.
      setCursor(null);
    }
  }, [generatedAt, storageKey]);

  const visible = changesSinceCursor(changes, cursor, Date.parse(generatedAt));
  return (
    <div className="space-y-3" data-board-zone="changed">
      <div className="flex items-end justify-between gap-3">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-sky-700 dark:text-sky-300">Changed since last visit</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {cursor ? `After ${formatBoardTimestamp(cursor)}` : "First visit: the last 24 hours"}
          </p>
        </div>
        <span className="rounded-full bg-sky-100 px-2.5 py-1 text-xs font-bold text-sky-800 dark:bg-sky-950 dark:text-sky-200">{visible.length}</span>
      </div>
      {visible.length === 0 ? (
        <ZoneEmpty title="No changes in this window" detail="Completed work, new gates, decisions, artifacts, and health transitions will collect here." />
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {visible.slice(0, 12).map((change) => {
            const content = (
              <>
                <span className="mt-0.5"><ChangeIcon kind={change.kind} /></span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold">{change.title}</span>
                  <span className="mt-1 block text-xs leading-5 opacity-80">{change.summary}</span>
                  <span className="mt-2 block text-[10px] font-semibold uppercase tracking-wide opacity-70">
                    {change.kind.replaceAll("-", " ")} · {formatBoardDuration(Date.parse(generatedAt) - Date.parse(change.occurredAt))} ago
                  </span>
                </span>
                {change.href && <ArrowRight className="mt-0.5 h-4 w-4 shrink-0 opacity-60" aria-hidden="true" />}
              </>
            );
            return change.href ? (
              <Link key={change.id} href={change.href} className={`flex gap-3 rounded-xl border p-3 transition hover:-translate-y-0.5 hover:shadow-sm ${KIND_STYLES[change.kind]}`}>
                {content}
              </Link>
            ) : (
              <div key={change.id} className={`flex gap-3 rounded-xl border p-3 ${KIND_STYLES[change.kind]}`}>
                {content}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
