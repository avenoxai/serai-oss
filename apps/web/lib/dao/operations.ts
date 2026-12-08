import {
  describeDataset,
  listOperationsForScope,
  resolveOperation,
  type HubDataset,
  type HubStore,
  type KpiDirection,
  type KpiMeasurementSource,
  type OperationCycleRecord,
  type OperationCycleStatus as CoreOperationCycleStatus,
  type OperationDatasetLinkRole,
  type OperationRecord,
  type OperationStatus as CoreOperationStatus
} from "@serai/core";
import { authorizeWebViewer } from "../actor-auth";
import { getRequestDbClient } from "../request-context";
import { loadRuntimeStoreSnapshot } from "../runtime-store";
import { resolveWebScope } from "../scope-resolver";

// These five were re-declared here as hand-written copies of the unions core owns in
// `types/enums.ts`, two of them under different names. A copy is not pinned to its source: adding
// an operation status, cycle status or KPI source to core and to the Postgres enum would widen
// core's union while these stayed narrow, so `toCycleEntry` would keep type-checking and the
// `=== "completed"` / `=== "active"` filters below would silently stop matching the new member.
// Aliases instead of copies, so widening core now propagates and the drift fails the build.
// The web-facing names are kept so `app/operations/page.tsx` and the DAO's own consumers are
// unaffected.
export type OperationStatus = CoreOperationStatus;
export type OperationKpiDirection = KpiDirection;
export type OperationKpiMeasurementSource = KpiMeasurementSource;
export type OperationCycleStatus = CoreOperationCycleStatus;
export type OperationDatasetRole = OperationDatasetLinkRole;

export type OperationKpiDefinition = {
  key: string;
  label: string;
  unit: string;
  direction: OperationKpiDirection;
  target: number;
};

export type OperationKpiMeasurement = {
  value: number | null;
  source: OperationKpiMeasurementSource;
};

export type OperationCycleEntry = {
  cycle_number: number;
  status: OperationCycleStatus;
  window_start: string;
  window_end: string;
  run_id?: string;
  task_id?: string;
  receipt_id?: string;
  kpi_measurements: Record<string, OperationKpiMeasurement>;
  outcome_summary: string;
  next_cycle_notes: string;
};

export type OperationLinkedDataset = {
  id: string;
  name: string;
  slug: string;
  role: OperationDatasetRole;
  freshness: {
    lastObservedAt?: string;
    lastIngestAt?: string;
    rowCount: number;
  };
};

export type OperationPlaybookPointers = {
  goalProfileId?: string;
  recipeId?: string;
  playbookSkillSlug?: string;
  runbookDocumentId?: string;
};

export type OperationSourceRecord = {
  id: string;
  workspaceId: string;
  projectId?: string;
  name: string;
  slug: string;
  objective: string;
  status: OperationStatus;
  nextFireAt?: string;
  kpis: OperationKpiDefinition[];
  cycles: OperationCycleEntry[];
  linkedDatasets: OperationLinkedDataset[];
  playbookPointers: OperationPlaybookPointers;
};

export type OperationKpiChip = OperationKpiDefinition & {
  lastMeasured: OperationKpiMeasurement;
  deltaToTarget: number | null;
  met: boolean | null;
  state: "met" | "missed" | "insufficient-data";
};

export type OperationListRow = {
  id: string;
  name: string;
  slug: string;
  status: OperationStatus;
  kpis: OperationKpiChip[];
  nextFireAt?: string;
  datasetFreshness: {
    linkedDatasetCount: number;
    staleDatasetCount: number;
    freshestObservedAt?: string;
    totalRows: number;
  };
};

export type OperationKpiTrend = OperationKpiDefinition & {
  points: Array<{
    cycle_number: number;
    value: number | null;
    source: OperationKpiMeasurementSource;
  }>;
};

export type OperationDetail = OperationListRow & {
  objective: string;
  kpiTrends: OperationKpiTrend[];
  cycles: OperationCycleEntry[];
  linkedDatasets: OperationLinkedDataset[];
  playbookPointers: OperationPlaybookPointers;
};

export type OperationsDashboardData = {
  source: "demo" | "supabase";
  scope: {
    workspaceId: string;
    projectId?: string;
  };
  stats: {
    operations: number;
    active: number;
    insufficientData: number;
    staleDatasets: number;
  };
  rows: OperationListRow[];
  detail?: OperationDetail;
};

// ------------------------------------------------------------------------------------------------
// Real-store source (ADR operations-layer v1). The DAO shapes the runtime store's operation
// primitives — operations + operation_cycles + operation_dataset_links + linked-dataset
// descriptors + the referenced schedule — into the read-only OperationSourceRecord the page shape
// is built from. Pre-migration the Supabase hydration facet returns empty operation collections,
// so this degrades to [] honestly (empty state) instead of crashing or fabricating rows.
// ------------------------------------------------------------------------------------------------

function toCycleEntry(cycle: OperationCycleRecord): OperationCycleEntry {
  return {
    cycle_number: cycle.cycleNumber,
    status: cycle.status,
    window_start: cycle.windowStart,
    window_end: cycle.windowEnd,
    run_id: cycle.runId,
    task_id: cycle.taskId,
    receipt_id: cycle.receiptId,
    kpi_measurements: cycle.kpiMeasurements,
    outcome_summary: cycle.outcomeSummary ?? "",
    next_cycle_notes: cycle.nextCycleNotes ?? ""
  };
}

function linkedDatasetsFor(dataset: HubDataset, operationId: string): OperationLinkedDataset[] {
  return (dataset.operationDatasetLinks ?? [])
    .filter((link) => link.operationId === operationId)
    .map((link) => {
      const record = (dataset.datasets ?? []).find((item) => item.id === link.datasetId);
      // describeDataset is the freshness oracle: it excludes voided-ingest rows and reports
      // rowCount / lastObservedAt / lastIngestAt from the same accumulation the brief reads.
      const descriptor = record ? describeDataset(dataset, record) : undefined;
      return {
        id: link.datasetId,
        name: descriptor?.name ?? link.datasetId,
        slug: descriptor?.slug ?? link.datasetId,
        role: link.role,
        freshness: {
          lastObservedAt: descriptor?.lastObservedAt,
          lastIngestAt: descriptor?.lastIngestAt,
          rowCount: descriptor?.rowCount ?? 0
        }
      };
    });
}

function nextFireFor(dataset: HubDataset, operation: OperationRecord): string | undefined {
  if (!operation.scheduleId) return undefined;
  const schedule = (dataset.workflowSchedules ?? []).find((item) => item.id === operation.scheduleId);
  // Only a live schedule has a meaningful next fire; paused/archived schedules do not tick.
  return schedule && schedule.status === "active" ? schedule.nextRunAt : undefined;
}

function toOperationSourceRecord(dataset: HubDataset, operation: OperationRecord): OperationSourceRecord {
  return {
    id: operation.id,
    workspaceId: operation.workspaceId,
    projectId: operation.projectId,
    name: operation.name,
    slug: operation.slug,
    objective: operation.objective,
    status: operation.status,
    nextFireAt: nextFireFor(dataset, operation),
    kpis: operation.kpis.map((kpi) => ({
      key: kpi.key,
      label: kpi.label,
      unit: kpi.unit ?? "",
      direction: kpi.direction,
      target: kpi.target
    })),
    cycles: (dataset.operationCycles ?? [])
      .filter((cycle) => cycle.operationId === operation.id)
      .map(toCycleEntry),
    linkedDatasets: linkedDatasetsFor(dataset, operation.id),
    playbookPointers: {
      goalProfileId: operation.goalProfileId,
      recipeId: operation.recipeId,
      playbookSkillSlug: operation.playbookSkillSlug,
      runbookDocumentId: operation.runbookDocumentId
    }
  };
}

/**
 * Build the read-only operation source records for a scope from a runtime dataset snapshot.
 * `listOperationsForScope` applies the workspace/project scope + status ordering; the per-record
 * mapping resolves cycles, linked-dataset freshness (describeDataset), and the referenced schedule.
 */
export function buildOperationSourceRecords(
  dataset: HubDataset,
  scope: { workspaceId: string; projectId?: string }
): OperationSourceRecord[] {
  return listOperationsForScope(dataset, scope.workspaceId, scope.projectId).map((operation) =>
    toOperationSourceRecord(dataset, operation)
  );
}

/**
 * Integration seam (now wired). The read-only operations source is the runtime store's operation
 * primitives, not a fixture. `resolveOperation` / `compileOperationBrief` stay the governed
 * single-operation reads for CLI/MCP; the web detail needs the full cycle ledger (run/task/receipt
 * evidence + every closed cycle) that the compact brief deliberately caps, so it reads the same
 * `operation_cycles` ledger the brief is compiled from. OPERATIONS_FIXTURE is retained only as a
 * deterministic shaping oracle for tests.
 */
export function resolveOperationsSource(
  store: HubStore,
  scope: { workspaceId: string; projectId?: string }
): OperationSourceRecord[] {
  return buildOperationSourceRecords(store.snapshot(), scope);
}

function inScope(item: { workspaceId: string; projectId?: string }, scope: { workspaceId: string; projectId?: string }) {
  if (item.workspaceId !== scope.workspaceId) return false;
  return !scope.projectId || !item.projectId || item.projectId === scope.projectId;
}

function mostRecentClosedCycle(operation: OperationSourceRecord): OperationCycleEntry | undefined {
  return [...operation.cycles]
    .filter((cycle) => cycle.status === "completed")
    .sort((left, right) => right.cycle_number - left.cycle_number)[0];
}

function deltaToTarget(
  value: number | null,
  target: number,
  direction: OperationKpiDirection,
  source: OperationKpiMeasurementSource
): number | null {
  if (source === "insufficient-data" || value === null) return null;
  return direction === "gte" ? value - target : target - value;
}

function shapeKpiChip(kpi: OperationKpiDefinition, measurement?: OperationKpiMeasurement): OperationKpiChip {
  const lastMeasured = measurement ?? { value: null, source: "insufficient-data" as const };
  const delta = deltaToTarget(lastMeasured.value, kpi.target, kpi.direction, lastMeasured.source);
  return {
    ...kpi,
    lastMeasured,
    deltaToTarget: delta,
    met: delta === null ? null : delta >= 0,
    state: delta === null ? "insufficient-data" : delta >= 0 ? "met" : "missed"
  };
}

function datasetFreshness(datasets: OperationLinkedDataset[]): OperationListRow["datasetFreshness"] {
  const latest = datasets
    .map((dataset) => dataset.freshness.lastObservedAt)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
  return {
    linkedDatasetCount: datasets.length,
    staleDatasetCount: datasets.filter((dataset) => !dataset.freshness.lastObservedAt).length,
    freshestObservedAt: latest,
    totalRows: datasets.reduce((sum, dataset) => sum + dataset.freshness.rowCount, 0)
  };
}

function shapeListRow(operation: OperationSourceRecord): OperationListRow {
  const latestCycle = mostRecentClosedCycle(operation);
  return {
    id: operation.id,
    name: operation.name,
    slug: operation.slug,
    status: operation.status,
    kpis: operation.kpis.map((kpi) => shapeKpiChip(kpi, latestCycle?.kpi_measurements[kpi.key])),
    nextFireAt: operation.nextFireAt,
    datasetFreshness: datasetFreshness(operation.linkedDatasets)
  };
}

function shapeDetail(operation: OperationSourceRecord): OperationDetail {
  const row = shapeListRow(operation);
  const closedCycles = operation.cycles
    .filter((cycle) => cycle.status === "completed")
    .sort((left, right) => left.cycle_number - right.cycle_number);
  return {
    ...row,
    objective: operation.objective,
    kpiTrends: operation.kpis.map((kpi) => ({
      ...kpi,
      points: closedCycles.map((cycle) => {
        const measurement = cycle.kpi_measurements[kpi.key] ?? { value: null, source: "insufficient-data" as const };
        return {
          cycle_number: cycle.cycle_number,
          value: measurement.value,
          source: measurement.source
        };
      })
    })),
    cycles: [...operation.cycles].sort((left, right) => right.cycle_number - left.cycle_number),
    linkedDatasets: operation.linkedDatasets,
    playbookPointers: operation.playbookPointers
  };
}

// Read-only: getOperationsDashboard shapes its view purely from the snapshot (buildOperationSourceRecords
// / resolveOperation) and never flushes, so it is served from the shared read snapshot (short TTL).
// See lib/runtime-snapshot-cache.ts. Operation mutations (if added) must use loadRuntimeStore.
async function loadOperationsStore(scope: { workspaceId?: string; projectId?: string }) {
  return loadRuntimeStoreSnapshot(scope, { sections: ["operations", "execution"] });
}

/**
 * Pure shaping core shared by the live DAO and the fixture-oracle tests: scope-filter, name-sort,
 * roll up the list stats, and resolve the optional detail by its (canonical, stored) slug. Kept
 * store-free so the fixture can drive the KPI-delta / insufficient-data / trend math deterministically.
 */
export function shapeOperationsDashboard(
  records: OperationSourceRecord[],
  scope: { workspaceId: string; projectId?: string },
  options: { source: "demo" | "supabase"; detailSlug?: string }
): OperationsDashboardData {
  const scoped = records
    .filter((operation) => inScope(operation, scope))
    .sort((left, right) => left.name.localeCompare(right.name));
  const rows = scoped.map(shapeListRow);
  const detailRecord = options.detailSlug
    ? scoped.find((operation) => operation.slug === options.detailSlug)
    : undefined;
  return {
    source: options.source,
    scope: { workspaceId: scope.workspaceId, projectId: scope.projectId },
    stats: {
      operations: rows.length,
      active: rows.filter((row) => row.status === "active").length,
      insufficientData: rows.filter((row) => row.kpis.some((kpi) => kpi.state === "insufficient-data")).length,
      staleDatasets: rows.filter((row) => row.datasetFreshness.staleDatasetCount > 0).length
    },
    rows,
    detail: detailRecord ? shapeDetail(detailRecord) : undefined
  };
}

export async function getOperationsDashboard(input: {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  slug?: string;
} = {}): Promise<OperationsDashboardData> {
  const db = await getRequestDbClient();
  const scope = await resolveWebScope(db, input);
  if ("error" in scope) {
    return {
      source: db.kind === "supabase" ? "supabase" : "demo",
      scope: { workspaceId: input.workspaceId ?? "", projectId: input.projectId },
      stats: { operations: 0, active: 0, insufficientData: 0, staleDatasets: 0 },
      rows: []
    };
  }

  const { workspaceId, projectId } = scope;
  const store = await loadOperationsStore({ workspaceId, projectId });
  const dataset = store.snapshot();
  await authorizeWebViewer(db, dataset, { workspaceId, projectId, requestedActorId: input.actorId });

  const records = buildOperationSourceRecords(dataset, { workspaceId, projectId });
  // resolveOperation tolerates an id OR a slug ref and returns the canonical stored slug; a ref
  // that resolves to nothing yields no detail (empty-state) rather than a crash.
  const detailSlug = input.slug
    ? resolveOperation(dataset, { workspaceId, projectId, operationRef: input.slug })?.slug
    : undefined;
  return shapeOperationsDashboard(records, { workspaceId, projectId }, {
    source: db.kind === "supabase" ? "supabase" : "demo",
    detailSlug
  });
}

// Retained ONLY as a deterministic shaping oracle for tests (see operations-dashboard.test.ts).
// The live DAO reads the runtime store; this fixture never feeds a real request.
export const OPERATIONS_FIXTURE: OperationSourceRecord[] = [
  {
    id: "op_serai_growth",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    name: "Serai Growth Ops",
    slug: "serai-growth-ops",
    objective: "Compound weekly launch and content loops from measured audience, funnel, and activation data.",
    status: "active",
    nextFireAt: "2026-07-13T09:00:00.000Z",
    kpis: [
      { key: "weekly_impressions", label: "Weekly X impressions", unit: "count", direction: "gte", target: 50000 },
      { key: "cost_per_signup", label: "Cost per signup", unit: "usd", direction: "lte", target: 8 }
    ],
    cycles: [
      {
        cycle_number: 3,
        status: "completed",
        window_start: "2026-06-29T00:00:00.000Z",
        window_end: "2026-07-06T00:00:00.000Z",
        run_id: "run_ops_growth_003",
        task_id: "task_ops_growth_003",
        receipt_id: "receipt_ops_growth_003",
        kpi_measurements: {
          weekly_impressions: { value: 61250, source: "computed" },
          cost_per_signup: { value: 6.4, source: "agent-reported" }
        },
        outcome_summary: "Distribution improved after narrowing posts to agent-control-plane operators.",
        next_cycle_notes: "Double down on workflow receipts and operation-cycle proof clips."
      },
      {
        cycle_number: 2,
        status: "completed",
        window_start: "2026-06-22T00:00:00.000Z",
        window_end: "2026-06-29T00:00:00.000Z",
        run_id: "run_ops_growth_002",
        task_id: "task_ops_growth_002",
        receipt_id: "receipt_ops_growth_002",
        kpi_measurements: {
          weekly_impressions: { value: 47300, source: "computed" },
          cost_per_signup: { value: null, source: "insufficient-data" }
        },
        outcome_summary: "Audience pull increased, but signup attribution was not complete enough to score CAC.",
        next_cycle_notes: "Patch tracking before using spend efficiency as a real KPI."
      },
      {
        cycle_number: 1,
        status: "completed",
        window_start: "2026-06-15T00:00:00.000Z",
        window_end: "2026-06-22T00:00:00.000Z",
        run_id: "run_ops_growth_001",
        task_id: "task_ops_growth_001",
        receipt_id: "receipt_ops_growth_001",
        kpi_measurements: {
          weekly_impressions: { value: 31200, source: "computed" },
          cost_per_signup: { value: null, source: "insufficient-data" }
        },
        outcome_summary: "Baseline cycle established the channel and landing metrics.",
        next_cycle_notes: "Separate founder CT posts from product proof posts in the dataset dims."
      }
    ],
    linkedDatasets: [
      {
        id: "dataset_growth_metrics",
        name: "Growth Metrics",
        slug: "serai_growth_metrics",
        role: "read",
        freshness: {
          lastObservedAt: "2026-07-06T00:00:00.000Z",
          lastIngestAt: "2026-07-06T00:08:00.000Z",
          rowCount: 1840
        }
      },
      {
        id: "dataset_signup_attribution",
        name: "Signup Attribution",
        slug: "signup_attribution",
        role: "write",
        freshness: {
          lastObservedAt: "2026-07-05T23:50:00.000Z",
          lastIngestAt: "2026-07-06T00:10:00.000Z",
          rowCount: 426
        }
      }
    ],
    playbookPointers: {
      goalProfileId: "goal_serai_growth",
      recipeId: "recipe_growth_cycle",
      playbookSkillSlug: "serai-growth-operator",
      runbookDocumentId: "doc_growth_runbook"
    }
  },
  {
    id: "op_connector_health",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    name: "Connector Health Review",
    slug: "connector-health-review",
    objective: "Review connector failures weekly and preserve a clean operations runway for external tools.",
    status: "paused",
    kpis: [
      { key: "failed_invocations", label: "Failed invocations", unit: "count", direction: "lte", target: 3 },
      { key: "recovery_minutes", label: "Median recovery", unit: "minutes", direction: "lte", target: 30 }
    ],
    cycles: [
      {
        cycle_number: 1,
        status: "completed",
        window_start: "2026-06-24T00:00:00.000Z",
        window_end: "2026-07-01T00:00:00.000Z",
        run_id: "run_connector_health_001",
        receipt_id: "receipt_connector_health_001",
        kpi_measurements: {
          failed_invocations: { value: 2, source: "computed" },
          recovery_minutes: { value: null, source: "insufficient-data" }
        },
        outcome_summary: "Failure volume is under target; recovery timing lacks consistent event stamps.",
        next_cycle_notes: "Instrument recovery timestamps before unpausing this operation."
      }
    ],
    linkedDatasets: [
      {
        id: "dataset_connector_events",
        name: "Connector Events",
        slug: "connector_events",
        role: "read",
        freshness: {
          rowCount: 0
        }
      }
    ],
    playbookPointers: {
      playbookSkillSlug: "serai-tools-and-policy"
    }
  }
];
