import Image from "next/image";
import type { LucideIcon } from "lucide-react";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

// Standard empty state. Defaults to the lantern spot illustration inside an
// always-dark medallion (the source art sits on pure black, so the medallion
// works in both themes); pass `icon` for a lighter-weight variant.
export function EmptyState({
  title,
  description,
  icon: Icon,
  action,
  className
}: {
  title: string;
  description?: React.ReactNode;
  icon?: LucideIcon;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <Card
      className={cn(
        "flex flex-col items-center justify-center gap-3 px-6 py-12 text-center",
        className
      )}
    >
      {Icon ? (
        <span className="flex h-12 w-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <Icon className="h-5 w-5" />
        </span>
      ) : (
        <span className="relative block h-24 w-24 overflow-hidden rounded-full bg-black ring-1 ring-emerald-500/20">
          <Image
            src="/illustrations/empty-lantern.png"
            alt=""
            fill
            sizes="96px"
            className="object-cover"
          />
        </span>
      )}
      <div className="space-y-1">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        {description && (
          <p className="mx-auto max-w-sm text-sm leading-6 text-muted-foreground">{description}</p>
        )}
      </div>
      {action && <div className="mt-2 flex flex-wrap items-center justify-center gap-2">{action}</div>}
    </Card>
  );
}
