"use client";

import { memo } from "react";
import { FileText, FolderClosed, Star } from "lucide-react";
import type { DocumentTreeNode } from "@serai/core";
import { cn } from "../../../lib/utils";

export function DocumentTreeNodes({ nodes, selectedId, pinned, onSelect }: {
  nodes: DocumentTreeNode[]; selectedId?: string; pinned: ReadonlySet<string>;
  onSelect: (documentId: string) => void;
}) {
  return <ul className="space-y-0.5">{nodes.map((node) => node.type === "folder" ? (
    <li key={node.path}><details open className="group">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded px-1.5 py-1 text-sm text-muted-foreground hover:bg-muted">
        <FolderClosed className="h-3.5 w-3.5 shrink-0" /><span className="truncate">{node.name}</span>
      </summary>
      <div className="ml-3 border-l border-border pl-1.5"><DocumentTreeNodes nodes={node.children ?? []} selectedId={selectedId} pinned={pinned} onSelect={onSelect} /></div>
    </details></li>
  ) : (
    <li key={node.path}><button type="button" onClick={() => node.documentId && onSelect(node.documentId)} className={cn(
      "flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-sm hover:bg-muted",
      node.documentId === selectedId && "bg-secondary text-secondary-foreground"
    )}>
      <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="flex-1 truncate">{node.title || node.name}</span>
      {node.documentId && pinned.has(node.documentId) && <Star className="h-3 w-3 shrink-0 fill-current text-amber-500" aria-label="Pinned" />}
    </button></li>
  ))}</ul>;
}

export const DocumentTreeView = memo(DocumentTreeNodes);
