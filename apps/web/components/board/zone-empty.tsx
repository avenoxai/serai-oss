import { CircleDashed } from "lucide-react";

export function ZoneEmpty({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="flex min-h-28 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/80 bg-muted/20 px-5 py-7 text-center">
      <CircleDashed className="h-5 w-5 text-muted-foreground/70" aria-hidden="true" />
      <p className="text-sm font-semibold text-foreground">{title}</p>
      <p className="max-w-sm text-xs leading-5 text-muted-foreground">{detail}</p>
    </div>
  );
}
