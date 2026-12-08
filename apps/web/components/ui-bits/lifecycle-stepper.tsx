import { cn } from "@/lib/utils";

export type LifecycleStep = {
  label: string;
  timestamp: string;
  reached: boolean;
};

export function LifecycleStepper({ steps }: { steps: LifecycleStep[] }) {
  return (
    <ol className="flex w-full items-start gap-1">
      {steps.map((step, idx) => {
        const isLast = idx === steps.length - 1;
        const nextReached = !isLast && steps[idx + 1]?.reached;
        return (
          <li key={step.label} className="flex flex-1 flex-col items-center">
            <div className="flex w-full items-center">
              <div
                className={cn(
                  "z-10 flex h-7 w-7 items-center justify-center rounded-full border text-[11px] font-medium",
                  step.reached
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-dashed border-border bg-card text-muted-foreground"
                )}
              >
                {idx + 1}
              </div>
              {!isLast && (
                <div
                  className={cn(
                    "h-px flex-1",
                    nextReached ? "bg-primary" : "bg-border"
                  )}
                />
              )}
            </div>
            <p
              className={cn(
                "mt-2 text-[11px] font-medium",
                step.reached ? "text-foreground" : "text-muted-foreground"
              )}
            >
              {step.label}
            </p>
            <p className="text-[10px] text-muted-foreground">{step.timestamp}</p>
          </li>
        );
      })}
    </ol>
  );
}
