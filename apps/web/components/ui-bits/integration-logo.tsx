import { Brain, Cable, Database, Github, Link2, ListTodo, Mail, Orbit } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

const APP_META: Record<
  string,
  { Icon: LucideIcon; classes: string }
> = {
  composio: {
    Icon: Cable,
    classes: "bg-violet-100 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300"
  },
  github: {
    Icon: Github,
    classes: "bg-zinc-900 text-zinc-100"
  },
  linear: {
    Icon: ListTodo,
    classes: "bg-sky-100 text-sky-800 dark:bg-sky-950/60 dark:text-sky-200"
  },
  mcp: {
    Icon: Link2,
    classes: "bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300"
  },
  mem0: {
    Icon: Brain,
    classes: "bg-cyan-100 text-cyan-800 dark:bg-cyan-950/60 dark:text-cyan-200"
  },
  native: {
    Icon: Orbit,
    classes: "bg-secondary text-secondary-foreground"
  },
  smartlead: {
    Icon: Mail,
    classes: "bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-200"
  },
  supabase: {
    Icon: Database,
    classes: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
  }
};

export function IntegrationLogo({
  appSlug,
  className
}: {
  appSlug: string;
  className?: string;
}) {
  const meta = APP_META[appSlug] ?? {
    Icon: Cable,
    classes: "bg-muted text-foreground"
  };
  const { Icon, classes } = meta;
  return (
    <div
      className={cn(
        "flex h-10 w-10 shrink-0 items-center justify-center rounded-md",
        classes,
        className
      )}
      aria-hidden
    >
      <Icon className="h-4 w-4" />
    </div>
  );
}
