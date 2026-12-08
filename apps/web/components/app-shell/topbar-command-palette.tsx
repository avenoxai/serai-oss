"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useState } from "react";

// cmdk + the full command list only matter once the palette actually opens, so the
// dialog is code-split and not loaded until the first ⌘K / click. That keeps cmdk off
// the shared hub-shell chunk that ships on every /app page. The trigger button and the
// keydown listener stay eager so the shortcut always works instantly.
const CommandPaletteDialog = dynamic(
  () => import("./command-palette-dialog").then((m) => m.CommandPaletteDialog),
  { ssr: false }
);

export function TopbarCommandPalette() {
  const [open, setOpen] = useState(false);
  // Once the palette has been opened we keep it mounted so close/re-open animations
  // play normally; we just avoid loading the chunk before the very first interaction.
  const [activated, setActivated] = useState(false);
  const warmDialog = useCallback(() => {
    void import("./command-palette-dialog");
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        warmDialog();
        setActivated(true);
        setOpen((prev) => !prev);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [warmDialog]);

  // Warm the code-split dialog chunk on intent signals instead of idle. That avoids stealing
  // cold-load bandwidth from the hub shell, while pointer/focus/route-data-ready still make the
  // common click path hot; ⌘K remains immediate because the key handler imports before opening.
  useEffect(() => {
    window.addEventListener("serai:route-data-ready", warmDialog);
    return () => window.removeEventListener("serai:route-data-ready", warmDialog);
  }, [warmDialog]);

  return (
    <>
      <button
        type="button"
        onClick={() => {
          warmDialog();
          setActivated(true);
          setOpen(true);
        }}
        onPointerEnter={warmDialog}
        onFocus={warmDialog}
        className="flex h-8 w-full max-w-md items-center gap-2 rounded-md border border-input bg-background px-3 text-xs text-muted-foreground transition-colors hover:bg-accent"
      >
        <kbd className="inline-flex h-5 select-none items-center gap-0.5 rounded border border-border bg-muted px-1.5 font-mono text-[10px] font-medium text-muted-foreground">
          ⌘ K
        </kbd>
        <span className="flex-1 text-left">Search commands, agents, documents...</span>
      </button>
      {activated ? <CommandPaletteDialog open={open} onOpenChange={setOpen} /> : null}
    </>
  );
}
