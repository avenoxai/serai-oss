import type { SupabaseClient } from "@supabase/supabase-js";
import { createDemoDataset } from "../../src/fixtures.js";
import { SupabaseHubStore } from "../../src/supabase-store.js";
import type { HubDataset, RunEventRecord } from "../../src/types.js";

type Row = Record<string, unknown>;
export interface RunEventQueryTrace {
  filters: Array<[string, string, unknown]>;
  orders: Array<[string, boolean]>;
  limit?: number;
  count?: "exact";
  head?: boolean;
  returned: string[];
}

// Evaluate PostgREST's nested AND/OR grammar, including quoted values; never ignore a predicate.
function splitTerms(expression: string): string[] {
  const terms: string[] = [];
  let start = 0, depth = 0, quoted = false, escaped = false;
  for (let i = 0; i < expression.length; i++) {
    const char = expression[i];
    if (escaped) { escaped = false; continue; }
    if (char === "\\" && quoted) { escaped = true; continue; }
    if (char === '"') { quoted = !quoted; continue; }
    if (quoted) continue;
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && depth === 0) { terms.push(expression.slice(start, i)); start = i + 1; }
  }
  terms.push(expression.slice(start));
  return terms;
}
// PostgreSQL compares timestamptz as instants, including fractional precision and offsets.
// This fixture oracle intentionally does not call the production event comparator.
function comparable(column: string, value: unknown): string | number | bigint | null {
  if (column === "occurred_at" && typeof value === "string") {
    const match = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
    if (!match) throw new Error(`Unsupported fixture timestamp: ${value}`);
    return BigInt(Date.parse(match[1]! + match[3]!)) * 1_000_000n +
      BigInt((match[2] ?? "").padEnd(9, "0"));
  }
  return value as string | number | null;
}
function matches(row: Row, expression: string): boolean {
  if (expression.startsWith("and(")) return splitTerms(expression.slice(4, -1)).every((term) => matches(row, term));
  if (expression.startsWith("or(")) return splitTerms(expression.slice(3, -1)).some((term) => matches(row, term));
  const match = /^([a-z_]+)\.(eq|gte|lte|gt|lt|is)\.(.*)$/.exec(expression);
  if (!match) throw new Error(`Unsupported fixture predicate: ${expression}`);
  const [, column, operator, raw] = match;
  const expected = raw === "null" ? null : raw!.startsWith('"') ? JSON.parse(raw!) : raw;
  const actual = comparable(column!, row[column!]);
  const comparisonValue = comparable(column!, typeof actual === "number" ? Number(expected) : expected);
  if (operator === "eq" || operator === "is") return actual === comparisonValue;
  if (actual == null || comparisonValue == null) return false;
  if (operator === "gte") return actual >= comparisonValue;
  if (operator === "lte") return actual <= comparisonValue;
  if (operator === "gt") return actual > comparisonValue;
  return actual! < comparisonValue!;
}

export function runEventFixture(index: number, overrides: Partial<RunEventRecord> = {}): RunEventRecord {
  return {
    id: `event_${String(index).padStart(3, "0")}`,
    workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
    runId: `run_${index}`, sequence: 1, actorId: "agent_codex", sessionId: "session_cursor",
    surface: "codex", eventType: "ToolResult", title: `Event ${index}`,
    occurredAt: new Date(Date.UTC(2026, 8, 5, 0, 0, index)).toISOString(),
    safePayload: {}, metadata: {}, ...overrides
  };
}

export function makeRunEventStore(events: RunEventRecord[], options: {
  seed?: HubDataset;
  beforeRead?: () => Promise<void>;
} = {}): { store: SupabaseHubStore; traces: RunEventQueryTrace[] } {
  const traces: RunEventQueryTrace[] = [];
  const rows = events.map((event): Row => ({
    id: event.id, workspace_id: event.workspaceId, project_id: event.projectId ?? null,
    scope: event.scope, run_id: event.runId, sequence: event.sequence, actor_id: event.actorId ?? null,
    session_id: event.sessionId ?? null, surface: event.surface ?? null, event_type: event.eventType,
    title: event.title, occurred_at: event.occurredAt, safe_payload: event.safePayload, metadata: event.metadata
  }));
  function from(table: string) {
    let single = false;
    const trace: RunEventQueryTrace = { filters: [], orders: [], returned: [] };
    const builder = {
      select: (_columns?: string, options?: { count?: "exact"; head?: boolean }) => {
        trace.count = options?.count; trace.head = options?.head; return builder;
      },
      eq: (column: string, value: unknown) => { trace.filters.push([column, "eq", value]); return builder; },
      is: (column: string, value: unknown) => { trace.filters.push([column, "is", value]); return builder; },
      gt: (column: string, value: unknown) => { trace.filters.push([column, "gt", value]); return builder; },
      gte: (column: string, value: unknown) => { trace.filters.push([column, "gte", value]); return builder; },
      lte: (column: string, value: unknown) => { trace.filters.push([column, "lte", value]); return builder; },
      or: (value: string) => { trace.filters.push(["", "or", value]); return builder; },
      order: (column: string, options?: { ascending?: boolean }) => {
        trace.orders.push([column, options?.ascending !== false]); return builder;
      },
      limit: (limit: number) => { trace.limit = limit; return builder; },
      maybeSingle: () => { single = true; return builder; },
      abortSignal: () => builder,
      then: async (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => {
        try {
          if (table === "run_events") await options.beforeRead?.();
          let data = table === "run_events" ? [...rows] : table === "workspaces" ?
            [{ id: "ws_demo", owner_id: "owner_demo", slug: "northwind", name: "Demo", settings: {} }] :
            table === "projects" ? [{ id: "proj_serai", workspace_id: "ws_demo", owner_id: "owner_demo", slug: "serai" }] : [];
          data = data.filter((row) => trace.filters.every(([column, operator, value]) => operator === "or"
            ? splitTerms(String(value)).some((term) => matches(row, term))
            : matches(row, `${column}.${operator}.${typeof value === "number" ? value : JSON.stringify(value)}`)));
          for (const [column, ascending] of [...trace.orders].reverse()) {
            data.sort((a, b) => {
              const left = comparable(column, a[column])!, right = comparable(column, b[column])!;
              return left === right ? 0 : (left < right ? -1 : 1) * (ascending ? 1 : -1);
            });
          }
          const count = trace.count === "exact" ? data.length : null;
          if (trace.limit !== undefined) data = data.slice(0, trace.limit);
          trace.returned = data.map((row) => String(row.id));
          if (table === "run_events") traces.push(trace);
          return resolve({ data: trace.head ? null : single ? data[0] ?? null : data, error: null, count });
        } catch (error) { if (reject) return reject(error); throw error; }
      }
    };
    return builder;
  }
  return {
    store: new SupabaseHubStore(options.seed ?? createDemoDataset(), {
      url: "http://127.0.0.1:1", serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: { from } as unknown as SupabaseClient
    }), traces
  };
}
