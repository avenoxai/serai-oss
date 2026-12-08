"use client";

import { useEffect, useState, type ReactNode } from "react";

type TooltipModule = typeof import("@/components/ui/tooltip");
type TooltipSide = "top" | "right" | "bottom" | "left";

let cachedTooltipModule: TooltipModule | null = null;
let tooltipModulePromise: Promise<TooltipModule> | null = null;

function loadTooltipModule() {
  if (cachedTooltipModule) return Promise.resolve(cachedTooltipModule);
  tooltipModulePromise ??= import("@/components/ui/tooltip").then((mod) => {
    cachedTooltipModule = mod;
    return mod;
  });
  return tooltipModulePromise;
}

export function LazyTooltip({
  children,
  content,
  side = "right"
}: {
  children: ReactNode;
  content: ReactNode;
  side?: TooltipSide;
}) {
  const [tooltipModule, setTooltipModule] = useState<TooltipModule | null>(cachedTooltipModule);

  useEffect(() => {
    if (tooltipModule) return undefined;
    let cancelled = false;
    void loadTooltipModule().then((mod) => {
      if (!cancelled) setTooltipModule(mod);
    });
    return () => {
      cancelled = true;
    };
  }, [tooltipModule]);

  if (!tooltipModule) return <>{children}</>;

  const { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } = tooltipModule;
  return (
    <TooltipProvider delayDuration={0}>
      <Tooltip>
        <TooltipTrigger asChild>{children}</TooltipTrigger>
        <TooltipContent side={side}>{content}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
