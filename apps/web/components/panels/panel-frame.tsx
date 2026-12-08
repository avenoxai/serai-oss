import Link from "next/link";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

export function PanelFrame({
  index,
  title,
  subtitle,
  viewAllHref,
  footer,
  children,
  className
}: {
  index: number;
  title: string;
  subtitle?: string;
  viewAllHref?: string;
  footer?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn("flex flex-col overflow-hidden p-0 gap-0", className)}>
      <div className="flex items-start justify-between gap-3 px-5 py-4">
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            <span className="text-muted-foreground">{index}.</span> {title}
          </h3>
          {subtitle && (
            <p className="mt-1 text-xs text-muted-foreground">{subtitle}</p>
          )}
        </div>
        {viewAllHref && (
          <Link
            href={viewAllHref}
            className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            View all
          </Link>
        )}
      </div>
      <div className="flex-1 px-5 pb-4">{children}</div>
      {footer && (
        <div className="mt-auto border-t border-border bg-muted/30 px-5 py-3 text-xs text-muted-foreground">
          {footer}
        </div>
      )}
    </Card>
  );
}
