"use client";

import { BrandLogo } from "@/components/app-shell/brand-logo";

// Thin client boundary for the coming-soon page. BrandLogo calls useId (illegal in a Server
// Component), and the static /brand/serai-lockup.svg is hard-filled #050505 so it disappears
// on the night background — the inline component inherits currentColor and does not.
export function BrandLockup({ className }: { className?: string }) {
  return <BrandLogo variant="lockup" className={className} />;
}
