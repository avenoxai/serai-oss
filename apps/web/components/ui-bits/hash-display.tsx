import { cn } from "@/lib/utils";

export function HashDisplay({ hash, className }: { hash: string; className?: string }) {
  return (
    <code className={cn("font-mono text-xs text-foreground", className)} title={hash}>
      {hash}
    </code>
  );
}
