"use client";

import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * One Obsidian-style breadcrumb segment.
 *
 * - `name`   the label shown for the segment. For folders this is the bare folder
 *            name; for the leaf (the document) this is the display name with a
 *            trailing `.md` stripped (see {@link splitPathCrumbs}).
 * - `prefix` the cumulative path up to and INCLUDING this segment. Folders carry
 *            their own path so `onOpenFolder` can navigate to a real location
 *            (e.g. `project`, `project/serai`, `project/serai/launch`). The leaf's
 *            prefix is the document's FULL real path including any `.md` extension —
 *            we strip the extension only for display, never from the prefix.
 * - `isLeaf` true for the final segment (the document), false for folder segments.
 */
export type PathCrumb = {
  name: string;
  prefix: string;
  isLeaf: boolean;
};

/**
 * Split a document path into Obsidian-style breadcrumb segments.
 *
 * Folder segments carry a cumulative `prefix` (the path up to and including that
 * folder) so a caller can open the folder. The final segment is the leaf document
 * (`isLeaf: true`).
 *
 * Display-name choice: the LEAF `name` strips a trailing `.md` extension for a
 * cleaner header (a doc named `Playbook.md` shows as `Playbook`), but the leaf
 * `prefix` keeps the real, unmodified path (`.../Playbook.md`) so callers always
 * have the true identifier. Folder names are never altered.
 *
 * Edge cases:
 * - empty / whitespace-only path -> `[]`
 * - leading and trailing slashes are ignored (no empty segments)
 * - a root-level doc (`Playbook.md`) yields a single leaf crumb
 *
 * @example
 * splitPathCrumbs("project/serai/launch/Playbook.md")
 * // [
 * //   { name: "project", prefix: "project",                     isLeaf: false },
 * //   { name: "serai",   prefix: "project/serai",               isLeaf: false },
 * //   { name: "launch",  prefix: "project/serai/launch",        isLeaf: false },
 * //   { name: "Playbook",prefix: "project/serai/launch/Playbook.md", isLeaf: true }
 * // ]
 */
export function splitPathCrumbs(path: string): PathCrumb[] {
  if (!path || !path.trim()) return [];

  // Drop leading/trailing slashes and any empty segments from doubled slashes.
  const segments = path.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return [];

  const lastIndex = segments.length - 1;
  const crumbs: PathCrumb[] = [];
  let cumulative = "";

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    cumulative = cumulative ? `${cumulative}/${segment}` : segment;
    const isLeaf = i === lastIndex;
    crumbs.push({
      // Strip a trailing `.md` for the leaf display name only; keep folders verbatim.
      name: isLeaf ? segment.replace(/\.md$/i, "") : segment,
      // Prefix always carries the real, unmodified cumulative path.
      prefix: cumulative,
      isLeaf
    });
  }

  return crumbs;
}

/**
 * Obsidian-style clickable path breadcrumb for the reader header.
 *
 * Folder crumbs become buttons that call `onOpenFolder(prefix)` (only when the
 * handler is provided; otherwise they render as muted, non-interactive spans).
 * The leaf is always a non-clickable current-document segment.
 *
 * Pure (hookless) on purpose: it can be unit-tested by calling it as a function.
 */
export function PathBreadcrumb({
  path,
  onOpenFolder,
  className
}: {
  path: string;
  onOpenFolder?: (prefix: string) => void;
  className?: string;
}) {
  const crumbs = splitPathCrumbs(path);
  if (crumbs.length === 0) return null;

  return (
    <nav
      aria-label="Document path"
      className={cn(
        "flex flex-wrap items-center gap-0.5 font-mono text-[11px] text-muted-foreground",
        className
      )}
    >
      {crumbs.map((crumb, index) => (
        <span key={crumb.prefix} className="flex items-center gap-0.5">
          {index > 0 && <ChevronRight aria-hidden className="h-3 w-3 shrink-0 text-muted-foreground/60" />}
          {crumb.isLeaf ? (
            <span aria-current="page" className="truncate text-foreground">
              {crumb.name}
            </span>
          ) : onOpenFolder ? (
            <button
              type="button"
              onClick={() => onOpenFolder(crumb.prefix)}
              className="truncate rounded px-0.5 transition-colors hover:bg-muted hover:text-foreground"
            >
              {crumb.name}
            </button>
          ) : (
            <span className="truncate">{crumb.name}</span>
          )}
        </span>
      ))}
    </nav>
  );
}
