"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { showErrorToast, showSuccessToast } from "@/components/ui-bits/lazy-toast";
import { cn } from "@/lib/utils";

export type CopyCommandMode = "terminal" | "prompt";

export interface CopyCommandProps {
  command: string;
  /** Small chip on the start of the bar (e.g. "curl", "npm"). Ignored when `leading` is set. */
  label?: string;
  /** Layout: single-line terminal row, or multi-line prompt block. Defaults to terminal. */
  mode?: CopyCommandMode;
  /** In prompt mode, collapse to a single-line copy affordance instead of the full block. */
  compact?: boolean;
  /** Short inline hint shown beside the label in the compact prompt affordance. */
  hint?: string;
  /** Element rendered at the start of the terminal bar (e.g. a channel selector), merged into the bar. */
  leading?: ReactNode;
  /** Show a terminal prompt glyph (❯) before the command. */
  glyph?: boolean;
  /** Optional toast text on copy. Defaults to "Copied". */
  toastMessage?: string;
  className?: string;
}

export function CopyCommand({
  command,
  label,
  mode = "terminal",
  compact = false,
  hint,
  leading,
  glyph = false,
  toastMessage = "Copied",
  className
}: CopyCommandProps) {
  const [copiedCommand, setCopiedCommand] = useState<string | null>(null);
  const copyAttempt = useRef(0);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copied = copiedCommand === command;

  useLayoutEffect(() => {
    setCopiedCommand(null);
    return () => {
      // A selection change or unmount retires pending writes and their feedback.
      copyAttempt.current += 1;
      clearTimeout(resetTimer.current);
      resetTimer.current = undefined;
    };
  }, [command]);

  const onCopy = async () => {
    const attempt = ++copyAttempt.current;
    clearTimeout(resetTimer.current);
    resetTimer.current = undefined;
    setCopiedCommand(null);
    try {
      await navigator.clipboard.writeText(command);
      if (attempt !== copyAttempt.current) return;
      setCopiedCommand(command);
      void showSuccessToast(toastMessage, undefined, () => attempt === copyAttempt.current);
      resetTimer.current = setTimeout(() => {
        setCopiedCommand(null);
        resetTimer.current = undefined;
      }, 1400);
    } catch {
      if (attempt !== copyAttempt.current) return;
      void showErrorToast(
        "Could not copy",
        { description: "Clipboard access was blocked." },
        () => attempt === copyAttempt.current
      );
    }
  };

  if (mode === "prompt" && compact) {
    // One-line affordance: the full prompt is copied, never shown — nobody reads it on the page.
    return (
      <button
        type="button"
        onClick={onCopy}
        aria-label="Copy agent prompt"
        className={cn(
          "group flex w-full items-center justify-between gap-3 rounded-md border border-border bg-muted/30 px-3 py-2.5 text-left transition-colors hover:border-foreground/30",
          className
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 font-mono text-[11px] text-foreground">{label ?? "Prompt"}</span>
          {hint ? (
            <span className="hidden truncate text-[10px] text-muted-foreground sm:inline">{hint}</span>
          ) : null}
        </span>
        <span className="flex shrink-0 items-center gap-1 text-[10px] font-medium text-muted-foreground transition-colors group-hover:text-foreground">
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? "Copied" : "Copy"}
        </span>
      </button>
    );
  }

  if (mode === "prompt") {
    return (
      <div className={cn("overflow-hidden rounded-md border border-border bg-muted/30", className)}>
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-1.5">
          <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
            {label ?? "Prompt"}
          </span>
          <button
            type="button"
            onClick={onCopy}
            className="flex items-center gap-1 text-[10px] text-muted-foreground transition-colors hover:text-foreground"
            aria-label="Copy prompt"
          >
            {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <pre className="max-h-[22rem] overflow-y-auto whitespace-pre-wrap break-words px-3 py-3 font-mono text-[11px] leading-5 text-foreground">
          {command}
        </pre>
      </div>
    );
  }

  // Terminal: the whole bar is clickable to copy (not just the icon). Optional leading slot + glyph.
  const leadingNode =
    leading ??
    (label ? (
      <span className="hidden items-center px-3 text-[10px] font-medium uppercase tracking-wider text-muted-foreground sm:inline-flex">
        {label}
      </span>
    ) : null);

  return (
    <div
      className={cn(
        "flex min-w-0 items-stretch overflow-hidden rounded-lg border border-border bg-muted/30 transition-colors focus-within:border-foreground/30",
        className
      )}
    >
      {leadingNode ? (
        <div className="flex shrink-0 items-center border-r border-border">{leadingNode}</div>
      ) : null}
      <button
        type="button"
        onClick={onCopy}
        aria-label="Copy command"
        title="Click to copy"
        className="group flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-foreground/[0.04]"
      >
        {glyph ? (
          <span className="shrink-0 select-none font-mono text-[11px] text-ember">❯</span>
        ) : null}
        <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground">{command}</code>
        <span className="shrink-0 text-muted-foreground transition-colors group-hover:text-foreground">
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        </span>
      </button>
    </div>
  );
}
