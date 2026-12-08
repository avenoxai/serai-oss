"use client";

import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";

export function MobileSidebarSheet({
  open,
  onOpenChange,
  children
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="left" className="w-72 max-w-[85vw] p-0">
        <SheetTitle className="sr-only">Hub navigation</SheetTitle>
        <SheetDescription className="sr-only">
          Mobile navigation, workspace picker, and hub status.
        </SheetDescription>
        {children}
      </SheetContent>
    </Sheet>
  );
}
