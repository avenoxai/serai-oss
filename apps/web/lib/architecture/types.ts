// Public architecture map (serai.run/architecture) — the typed contract shared by the
// bilingual content module (`map-data.ts`) and the interactive page.
//
// The map is the public twin of docs/system-map.html: the same nodes, edges, and spine
// flows (ids must match exactly — `architecture-map-drift.test.ts` enforces it), but
// written as plain-language "what does what" in English and Turkish. Implementation
// internals (table names, verb inventories, hosts, env names, deploy topology) never
// belong here — this page is served to anonymous visitors.

export type Locale = "en" | "tr";

export const LOCALES: readonly Locale[] = ["en", "tr"];

/** One string per supported locale. Both are required and must be non-empty. */
export type Localized = Record<Locale, string>;

export type ArchLayerId = "agents" | "surfaces" | "core" | "data" | "external";

export type ArchEdgeKind = "governed-write" | "read" | "event" | "external";

export interface ArchLayer {
  id: ArchLayerId;
  name: Localized;
  /** One sentence: what this whole column is for. */
  blurb: Localized;
}

/** A named group inside the core column (Context & Retrieval, Governance & Audit, …). */
export interface ArchCluster {
  id: string;
  name: Localized;
  blurb: Localized;
}

export interface ArchNode {
  id: string;
  layer: ArchLayerId;
  /** Only core nodes carry a cluster. */
  cluster?: string;
  label: Localized;
  /** One or two plain sentences: the role this piece plays. */
  purpose: Localized;
  /** Up to three short "what it does" bullets — responsibilities, never internals. */
  does: Localized[];
}

export interface ArchEdge {
  from: string;
  to: string;
  kind: ArchEdgeKind;
  /** Why this wire exists, in a short phrase. */
  purpose: Localized;
}

export interface ArchFlowStep {
  nodeId: string;
  note: Localized;
}

/** A numbered spine flow (A–K): one end-to-end path through the system. */
export interface ArchFlow {
  id: string;
  name: Localized;
  summary: Localized;
  steps: ArchFlowStep[];
}

export interface ArchitectureMap {
  layers: ArchLayer[];
  clusters: ArchCluster[];
  nodes: ArchNode[];
  edges: ArchEdge[];
  flows: ArchFlow[];
}
