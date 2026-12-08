import Link from "next/link";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CircleHelp,
  Clock3,
  Coins,
  Gauge,
  ShieldAlert,
  UserRoundCheck
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ChangedSinceVisit } from "./changed-since-visit";
import { formatBoardDuration, type BoardHealthSignal, type BoardSnapshot } from "./model";
import { ZoneEmpty } from "./zone-empty";

const ATTENTION_STYLE = {
  now: "border-rose-300 bg-rose-50/90 shadow-[inset_5px_0_0_0_rgb(225_29_72)] dark:border-rose-900 dark:bg-rose-950/35",
  today: "border-amber-200 bg-amber-50/80 shadow-[inset_5px_0_0_0_rgb(245_158_11)] dark:border-amber-900 dark:bg-amber-950/30",
  soon: "border-sky-200 bg-sky-50/80 shadow-[inset_5px_0_0_0_rgb(14_165_233)] dark:border-sky-900 dark:bg-sky-950/30"
} as const;

const HEALTH_STYLE: Record<BoardHealthSignal["status"], string> = {
  green: "border-emerald-200 bg-emerald-50 dark:border-emerald-900/60 dark:bg-emerald-950/30",
  amber: "border-amber-200 bg-amber-50 dark:border-amber-900/60 dark:bg-amber-950/30",
  red: "border-rose-300 bg-rose-50 shadow-[inset_4px_0_0_0_rgb(225_29_72)] dark:border-rose-900 dark:bg-rose-950/35",
  unknown: "border-slate-300 border-dashed bg-slate-100/70 dark:border-slate-700 dark:bg-slate-900/45"
};

function ZoneHeader({ icon: Icon, eyebrow, title, count, tone = "text-foreground" }: {
  icon: typeof AlertTriangle;
  eyebrow: string;
  title: string;
  count?: number;
  tone?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="flex items-center gap-3">
        <span className={`flex h-10 w-10 items-center justify-center rounded-xl bg-background/80 shadow-sm ${tone}`}><Icon className="h-5 w-5" /></span>
        <div>
          <p className={`text-[10px] font-bold uppercase tracking-[0.2em] ${tone}`}>{eyebrow}</p>
          <h2 className="mt-0.5 text-lg font-semibold text-foreground">{title}</h2>
        </div>
      </div>
      {count !== undefined && <span className="rounded-full border bg-background/80 px-2.5 py-1 text-xs font-bold text-foreground">{count}</span>}
    </div>
  );
}

export function HealthZone({ health }: { health: BoardHealthSignal[] }) {
  return (
    <section className="rounded-2xl border bg-card/80 p-5 shadow-sm" data-board-zone="health">
      <ZoneHeader icon={Gauge} eyebrow="Trust map" title="Health" count={health.length} tone="text-emerald-700 dark:text-emerald-300" />
      <div className="mt-4 grid gap-2 sm:grid-cols-2">
        {health.length === 0 ? (
          <div className="sm:col-span-2"><ZoneEmpty title="No health signals" detail="No evidence axes were available for the active scope; this is unknown, not unhealthy." /></div>
        ) : health.map((signal) => (
          <article
            key={signal.key}
            data-health-status={signal.status}
            className={`rounded-xl border p-3 ${HEALTH_STYLE[signal.status]}`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-bold uppercase tracking-wide text-foreground">{signal.label}</span>
              <span className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground">
                {signal.status === "unknown" ? "UNKNOWN" : `${Math.round((signal.score ?? 0) * 100)}% · ${signal.status}`}
              </span>
            </div>
            <p className="mt-2 text-xs leading-5 text-muted-foreground">{signal.reason}</p>
          </article>
        ))}
      </div>
      <Link href="/ops" className="mt-4 inline-flex items-center gap-1.5 text-xs font-semibold text-primary hover:underline">
        Open six-signal operations view <ArrowRight className="h-3.5 w-3.5" />
      </Link>
    </section>
  );
}

export function SituationBoard({ snapshot, actorId }: { snapshot: BoardSnapshot; actorId: string }) {
  return (
    <div className="space-y-4">
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.45fr)_minmax(22rem,0.8fr)]">
        <section className="rounded-2xl border border-rose-200/80 bg-gradient-to-br from-rose-50/70 via-card to-card p-5 shadow-sm dark:border-rose-950 dark:from-rose-950/20" data-board-zone="attention">
          <ZoneHeader icon={ShieldAlert} eyebrow="Ranked operator inbox" title="Attention" count={snapshot.attention.length} tone="text-rose-700 dark:text-rose-300" />
          <div className="mt-4 space-y-2">
            {snapshot.attention.length === 0 ? (
              <ZoneEmpty title="No operator actions" detail="Approvals, questions, blocked work, stale fleets, credentials, schedules, and sync conflicts are clear." />
            ) : snapshot.attention.slice(0, 12).map((item, index) => (
              <article key={item.id} data-urgency={item.urgency} className={`rounded-xl border p-4 ${ATTENTION_STYLE[item.urgency]}`}>
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-background text-xs font-black text-foreground shadow-sm">{index + 1}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-foreground">{item.title}</h3>
                      <span className="rounded-full border bg-background/70 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-muted-foreground">{item.domain}</span>
                      <span className="rounded-full bg-background/70 px-2 py-0.5 text-[10px] font-black uppercase tracking-wide text-foreground">{item.urgency} · {formatBoardDuration(item.ageMs)}</span>
                    </div>
                    <p className="mt-2 text-xs leading-5 text-foreground"><span className="font-semibold">Why:</span> {item.why}</p>
                    <p className="mt-1 text-xs leading-5 text-muted-foreground"><span className="font-semibold text-foreground">If ignored:</span> {item.consequence}</p>
                  </div>
                  {item.action.href ? (
                    <Button asChild size="sm" variant={item.urgency === "now" ? "destructive" : "outline"}>
                      <Link href={item.action.href}>{item.action.label}<ArrowRight className="h-3.5 w-3.5" /></Link>
                    </Button>
                  ) : (
                    <code className="rounded-md border bg-background/80 px-2.5 py-2 text-[10px] text-foreground">{item.action.command}</code>
                  )}
                </div>
              </article>
            ))}
          </div>
        </section>

        <div className="grid gap-4">
          <section className="rounded-2xl border border-emerald-200 bg-emerald-50/60 p-5 shadow-sm dark:border-emerald-950 dark:bg-emerald-950/20" data-board-zone="running">
            <ZoneHeader icon={Activity} eyebrow="In motion" title="Running" count={snapshot.running.length} tone="text-emerald-700 dark:text-emerald-300" />
            <div className="mt-4 space-y-2">
              {snapshot.running.length === 0 ? (
                <ZoneEmpty title="Nothing running" detail="No live run or delegation fleet is active in this scope." />
              ) : snapshot.running.map((item) => (
                <Link key={item.id} href={item.href} className="flex items-center gap-3 rounded-xl border border-emerald-200 bg-background/80 p-3 hover:bg-background dark:border-emerald-900/50">
                  <span className="relative flex h-3 w-3 shrink-0"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" /><span className="relative inline-flex h-3 w-3 rounded-full bg-emerald-500" /></span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold text-foreground">{item.title}</span>
                    <span className="mt-0.5 block text-[11px] text-muted-foreground">{item.kind} · {item.laneCount ? `${item.laneCount} lanes · ` : ""}{formatBoardDuration(item.ageMs)} elapsed</span>
                  </span>
                  <ArrowRight className="h-4 w-4 text-muted-foreground" />
                </Link>
              ))}
            </div>
          </section>

          <section className="rounded-2xl border border-amber-200 bg-amber-50/60 p-5 shadow-sm dark:border-amber-950 dark:bg-amber-950/20" data-board-zone="stuck">
            <ZoneHeader icon={AlertTriangle} eyebrow="Blocked or silent" title="Stuck" count={snapshot.stuck.length} tone="text-amber-700 dark:text-amber-300" />
            <div className="mt-4 space-y-2">
              {snapshot.stuck.length === 0 ? (
                <ZoneEmpty title="Nothing stuck" detail="No blocked, approval-waiting, unclaimed, or two-hour-silent task is visible." />
              ) : snapshot.stuck.map((item) => (
                <article key={item.id} className="rounded-xl border border-amber-300 bg-background/85 p-3 shadow-[inset_4px_0_0_0_rgb(245_158_11)] dark:border-amber-900">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="text-sm font-semibold text-foreground">{item.title}</h3>
                    <span className="shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-black uppercase text-amber-800 dark:bg-amber-950 dark:text-amber-200">{formatBoardDuration(item.durationMs)} stuck</span>
                  </div>
                  <p className="mt-2 text-xs leading-5 text-foreground">{item.reason}</p>
                  <dl className="mt-3 grid gap-2 text-[11px] sm:grid-cols-2">
                    <div><dt className="font-semibold uppercase tracking-wide text-muted-foreground">Blocked by</dt><dd className="mt-0.5 text-foreground">{item.blockingDependency}</dd></div>
                    <div><dt className="font-semibold uppercase tracking-wide text-muted-foreground">Impact</dt><dd className="mt-0.5 text-foreground">{item.impactedObjective}</dd></div>
                  </dl>
                  <Link href={item.nextUnblockAction.href} className="mt-3 inline-flex items-center gap-1.5 text-xs font-bold text-amber-800 hover:underline dark:text-amber-200">
                    Next: {item.nextUnblockAction.label}<ArrowRight className="h-3.5 w-3.5" />
                  </Link>
                </article>
              ))}
            </div>
          </section>
        </div>
      </div>

      <section className="rounded-2xl border border-sky-200 bg-sky-50/50 p-5 shadow-sm dark:border-sky-950 dark:bg-sky-950/20">
        <ChangedSinceVisit actorId={actorId} scope={snapshot.scope} generatedAt={snapshot.generatedAt} changes={snapshot.changes} />
      </section>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.25fr)_minmax(19rem,0.75fr)]">
        <HealthZone health={snapshot.health} />
        <section className="relative overflow-hidden rounded-2xl border border-violet-200 bg-gradient-to-br from-violet-50 via-card to-card p-5 shadow-sm dark:border-violet-950 dark:from-violet-950/25" data-board-zone="cost-output">
          <div className="absolute -right-8 -top-8 h-28 w-28 rounded-full bg-violet-200/30 blur-2xl dark:bg-violet-800/20" />
          <ZoneHeader icon={Coins} eyebrow="Value evidence" title="Cost & output" tone="text-violet-700 dark:text-violet-300" />
          <div className="mt-5 rounded-xl border border-dashed border-violet-300 bg-background/60 p-5 text-center dark:border-violet-800">
            <CircleHelp className="mx-auto h-6 w-6 text-violet-500" />
            <p className="mt-2 text-sm font-black uppercase tracking-[0.16em] text-violet-800 dark:text-violet-200">Not yet measured</p>
            <p className="mt-2 text-xs leading-5 text-muted-foreground">{snapshot.costAndOutput.reason}</p>
          </div>
          <div className="mt-4 grid grid-cols-2 gap-2 text-center text-[11px] text-muted-foreground">
            <div className="rounded-lg border bg-background/60 p-2"><Clock3 className="mx-auto mb-1 h-4 w-4" />Runtime unknown</div>
            <div className="rounded-lg border bg-background/60 p-2"><UserRoundCheck className="mx-auto mb-1 h-4 w-4" />Acceptance unknown</div>
          </div>
        </section>
      </div>
    </div>
  );
}
