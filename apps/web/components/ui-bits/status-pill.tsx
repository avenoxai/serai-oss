import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const statusPillVariants = cva(
  "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium",
  {
    variants: {
      tone: {
        live: "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/50 dark:bg-emerald-950/40 dark:text-emerald-300",
        idle: "border-border bg-muted text-muted-foreground",
        healthy: "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/50 dark:bg-emerald-950/40 dark:text-emerald-300",
        pending: "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-300",
        committed: "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/50 dark:bg-emerald-950/40 dark:text-emerald-300",
        read: "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/50 dark:bg-emerald-950/40 dark:text-emerald-300",
        write: "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-300",
        external: "border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/40 dark:text-rose-300",
        destructive: "border-rose-300 bg-rose-100 text-rose-800 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-200",
        neutral: "border-border bg-card text-foreground"
      },
      withDot: {
        true: "",
        false: ""
      }
    },
    defaultVariants: {
      tone: "neutral",
      withDot: false
    }
  }
);

const dotVariants = cva("h-1.5 w-1.5 rounded-full", {
  variants: {
    tone: {
      live: "bg-emerald-500",
      idle: "bg-muted-foreground/60",
      healthy: "bg-emerald-500",
      pending: "bg-amber-500",
      committed: "bg-emerald-500",
      read: "bg-emerald-500",
      write: "bg-amber-500",
      external: "bg-rose-500",
      destructive: "bg-rose-600",
      neutral: "bg-muted-foreground"
    }
  },
  defaultVariants: { tone: "neutral" }
});

type StatusPillProps = React.HTMLAttributes<HTMLSpanElement> &
  VariantProps<typeof statusPillVariants> & {
    children: React.ReactNode;
  };

export type StatusPillTone = NonNullable<VariantProps<typeof statusPillVariants>["tone"]>;

export function StatusPill({ className, tone, withDot, children, ...props }: StatusPillProps) {
  return (
    <span className={cn(statusPillVariants({ tone, withDot }), className)} {...props}>
      {withDot && <span className={dotVariants({ tone })} />}
      {children}
    </span>
  );
}
