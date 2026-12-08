import type { AgentSurface, UUID } from "../types.js";

export type LatencySpanUnitKind =
  | "request"
  | "hook"
  | "tool"
  | "subsystem"
  | "store"
  | "benchmark"
  | "model-routing"
  | "telemetry";

export type LatencySpanStatus = "ok" | "error";

export interface LatencySpanDraft {
  traceId: UUID;
  parentSpanId?: UUID;
  at: string;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  sessionRef?: string;
  requestId?: string;
  unitKind: LatencySpanUnitKind;
  unitName: string;
  startOffsetMs: number;
  durationMs: number;
  status: LatencySpanStatus;
  metadata?: Record<string, unknown>;
}

export interface LatencySpanRecord extends LatencySpanDraft {
  id: UUID;
  codeVersion: string;
  sampleRate: number;
}

export interface LatencySpanQuery {
  workspaceId: UUID;
  projectId?: UUID;
  traceId?: UUID;
  sessionRef?: string;
  unitKind?: LatencySpanUnitKind;
  unitName?: string;
  since?: string;
  limit?: number;
}

export interface LatencyTracerClock {
  now(): number;
  isoNow(): string;
}

export interface LatencySpanHandle {
  readonly id: UUID;
  end(status?: LatencySpanStatus, metadata?: Record<string, unknown>): void;
}

export interface LatencyTracer {
  readonly enabled: true;
  readonly traceId: UUID;
  startSpan(input: {
    unitKind: LatencySpanUnitKind;
    unitName: string;
    metadata?: Record<string, unknown>;
  }): LatencySpanHandle;
  finish(status?: LatencySpanStatus, metadata?: Record<string, unknown>): void;
  drain(): LatencySpanRecord[];
}

export interface LatencyTracerOptions {
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  sessionRef?: string;
  requestId?: string;
  unitKind?: LatencySpanUnitKind;
  unitName?: string;
  metadata?: Record<string, unknown>;
  sampleRate?: number;
  /** Hard per-root retention ceiling, including the request root and telemetry span. */
  maxSpans?: number;
  random?: () => number;
  idFactory?: () => UUID;
  clock?: LatencyTracerClock;
  codeVersion?: string;
}

export interface LatencySpanAggregate {
  unitKind: LatencySpanUnitKind;
  unitName: string;
  count: number;
  totalMs: number;
  avgMs: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface LatencyTraceBreakdownItem {
  spanId: UUID;
  parentSpanId?: UUID;
  unitKind: LatencySpanUnitKind;
  unitName: string;
  durationMs: number;
  selfMs: number;
  percentOfTrace: number;
  status: LatencySpanStatus;
  metadata?: Record<string, unknown>;
}

export interface LatencyReport {
  traceId?: UUID;
  sessionRef?: string;
  totalMs: number;
  spans: LatencyTraceBreakdownItem[];
  aggregates: LatencySpanAggregate[];
  telemetryOverheadMs: number;
}
