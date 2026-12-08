import type { AgentSurface, UUID } from "../enums.js";
import type { ScopedResource } from "./_base.js";

export type WorklogEntryKind = "decision" | "milestone" | "direction";

export interface WorklogEntryRefs {
  receiptIds?: string[];
  commits?: string[];
  docs?: string[];
  tasks?: string[];
  links?: string[];
}

export interface WorklogEntry extends ScopedResource {
  id: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: string;
  kind: WorklogEntryKind;
  title: string;
  summary: string;
  refs?: WorklogEntryRefs;
  recordedAt: string;
  createdAt: string;
}
