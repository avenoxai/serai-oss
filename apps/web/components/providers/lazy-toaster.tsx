"use client";

import dynamic from "next/dynamic";
import type * as SonnerModule from "@/components/ui/sonner";

type ToasterProps = React.ComponentProps<typeof SonnerModule.Toaster>;

const DeferredToaster = dynamic<ToasterProps>(
  () => import("@/components/ui/sonner").then((mod) => mod.Toaster),
  { ssr: false }
);

export function LazyToaster(props: ToasterProps) {
  return <DeferredToaster {...props} />;
}
