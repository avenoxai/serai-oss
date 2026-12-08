import Link from "next/link";
import { Activity, Boxes, CalendarClock, CircleHelp, Cloud, Database, Terminal } from "lucide-react";
import { formatBoardDuration, formatBoardTimestamp, type OpsStatusRow } from "./model";

const STATUS_STYLE: Record<OpsStatusRow["status"], string> = {
  green: "border-emerald-200 bg-emerald-50/70 dark:border-emerald-900/60 dark:bg-emerald-950/30",
  amber: "border-amber-200 bg-amber-50/80 dark:border-amber-900/60 dark:bg-amber-950/30",
  red: "border-rose-300 bg-rose-50/90 shadow-[inset_4px_0_0_0_rgb(225_29_72)] dark:border-rose-900 dark:bg-rose-950/35",
  unknown: "border-slate-300 border-dashed bg-slate-100/60 dark:border-slate-700 dark:bg-slate-900/40"
};

const STATUS_DOT: Record<OpsStatusRow["status"], string> = {
  green: "bg-emerald-500",
  amber: "bg-amber-500",
  red: "bg-rose-600",
  unknown: "border border-slate-400 bg-transparent"
};

const LABELS: Record<OpsStatusRow["key"], string> = {
  serving: "Serving & deploy",
  supabase: "Supabase",
  sync: "Sync & outbox",
  "scheduler-janitor": "Scheduler & janitor",
  fleets: "Active fleets",
  dependencies: "mem0 & hydration"
};

function RowIcon({ rowKey }: { rowKey: OpsStatusRow["key"] }) {
  const Icon = rowKey === "serving" ? Cloud
    : rowKey === "supabase" ? Database
      : rowKey === "sync" ? Activity
        : rowKey === "scheduler-janitor" ? CalendarClock
          : rowKey === "fleets" ? Boxes
            : CircleHelp;
  return <Icon className="h-5 w-5" aria-hidden="true" />;
}

export function OpsStatusBoard({ rows }: { rows: OpsStatusRow[] }) {
  return (
    <section className="space-y-2" aria-label="Operations status">
      {rows.map((row, index) => (
        <article
          key={row.key}
          data-ops-key={row.key}
          data-health-status={row.status}
          className={`grid gap-4 rounded-xl border p-4 md:grid-cols-[2.2rem_12rem_7rem_1fr_12rem] md:items-center ${STATUS_STYLE[row.status]}`}
        >
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-background/70 text-foreground shadow-sm">
            <RowIcon rowKey={row.key} />
          </div>
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">Signal {index + 1} of 6</p>
            <h2 className="mt-1 text-sm font-semibold text-foreground">{LABELS[row.key]}</h2>
          </div>
          <div className="flex items-center gap-2">
            <span className={`h-2.5 w-2.5 rounded-full ${STATUS_DOT[row.status]}`} />
            <span className="text-xs font-bold uppercase tracking-wide text-foreground">{row.status}</span>
          </div>
          <div>
            <p className="text-sm leading-5 text-foreground">{row.reason}</p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              Last good: {row.lastGoodAt ? formatBoardTimestamp(row.lastGoodAt) : "never observed"} · signal {formatBoardDuration(row.signalAgeMs)} old
            </p>
          </div>
          {row.drilldown.href ? (
            <Link href={row.drilldown.href} className="inline-flex items-center justify-center rounded-md border bg-background/80 px-3 py-2 text-xs font-semibold text-foreground hover:bg-background">
              {row.drilldown.label}
            </Link>
          ) : (
            <div className="rounded-md border bg-background/80 px-3 py-2">
              <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground"><Terminal className="h-3 w-3" /> {row.drilldown.label}</span>
              <code className="mt-1 block break-all text-[10px] text-foreground">{row.drilldown.command}</code>
            </div>
          )}
        </article>
      ))}
    </section>
  );
}
