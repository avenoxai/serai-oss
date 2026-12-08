"use client";

/**
 * Client-side inbox filters over the already-fetched approvals dashboard rows.
 *
 * v1 is intentionally client-side: the DAO already returns the full pending queue plus the
 * newest-200 terminal history in one payload, so narrowing by status / risk / agent needs
 * NO new query params and NO new endpoint (mission: DAO/query untouched).
 *
 * The component is presentational + fully controlled — the parent (page-client) owns the
 * {@link ApprovalFilters} state and derives the visible rows with the pure
 * {@link filterApprovalRows}. Keeping the filter a plain value + onChange (rather than an
 * internal-state + effect-callback) means one `useState` in page-client with no risk of an
 * effect-driven refetch/render loop.
 */

export type ApprovalStatusFilter = "all" | "pending" | "approved" | "rejected" | "expired";
export type ApprovalRiskFilter = "all" | "read" | "write" | "external" | "destructive";

export type ApprovalFilters = {
  status: ApprovalStatusFilter;
  risk: ApprovalRiskFilter;
  /** An actorId, or "all". */
  agent: string;
};

/**
 * Pending-first default: the queue opens showing only the rows that still need a decision,
 * preserving the surface's historical "pending only" landing state.
 */
export const DEFAULT_APPROVAL_FILTERS: ApprovalFilters = {
  status: "pending",
  risk: "all",
  agent: "all"
};

/**
 * Minimal structural row the filters read. Satisfied by both `ApprovalDashboardRow`
 * (actorId + agentDisplayName) and `ApprovalSummaryRow` (agentId), so the pure helpers are
 * reusable across surfaces without importing a heavy DAO type.
 */
export type ApprovalFilterRow = {
  status: string;
  riskLevel: string;
  actorId?: string;
  agentId?: string;
  agentDisplayName?: string;
};

function rowAgentKey(row: ApprovalFilterRow): string {
  return row.actorId ?? row.agentId ?? "unknown";
}

function rowAgentLabel(row: ApprovalFilterRow): string {
  return row.agentDisplayName ?? rowAgentKey(row);
}

/**
 * Pure, order-preserving filter. Because it never reorders, passing a pending-first union
 * keeps the pending rows first within any status selection.
 */
export function filterApprovalRows<T extends ApprovalFilterRow>(
  rows: readonly T[],
  filters: ApprovalFilters
): T[] {
  return rows.filter((row) => {
    if (filters.status !== "all" && row.status !== filters.status) return false;
    if (filters.risk !== "all" && row.riskLevel !== filters.risk) return false;
    if (filters.agent !== "all" && rowAgentKey(row) !== filters.agent) return false;
    return true;
  });
}

/** Distinct agents present in the fetched rows, label-sorted, for the agent dropdown. */
export function deriveApprovalAgentOptions<T extends ApprovalFilterRow>(
  rows: readonly T[]
): Array<{ value: string; label: string }> {
  const seen = new Map<string, string>();
  for (const row of rows) {
    const key = rowAgentKey(row);
    if (!seen.has(key)) seen.set(key, rowAgentLabel(row));
  }
  return [...seen.entries()]
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function approvalFiltersAreDefault(filters: ApprovalFilters): boolean {
  return (
    filters.status === DEFAULT_APPROVAL_FILTERS.status &&
    filters.risk === DEFAULT_APPROVAL_FILTERS.risk &&
    filters.agent === DEFAULT_APPROVAL_FILTERS.agent
  );
}

const STATUS_OPTIONS: Array<{ value: ApprovalStatusFilter; label: string }> = [
  { value: "all", label: "All statuses" },
  { value: "pending", label: "Pending" },
  { value: "approved", label: "Approved" },
  { value: "rejected", label: "Rejected" },
  { value: "expired", label: "Expired" }
];

const RISK_OPTIONS: Array<{ value: ApprovalRiskFilter; label: string }> = [
  { value: "all", label: "All risk" },
  { value: "read", label: "Read" },
  { value: "write", label: "Write" },
  { value: "external", label: "External" },
  { value: "destructive", label: "Destructive" }
];

const SELECT_CLASS = "rounded-md border border-border bg-background px-3 py-2 text-sm";

export function ApprovalsFilters<T extends ApprovalFilterRow>({
  rows,
  value,
  onChange,
  resultCount
}: {
  rows: readonly T[];
  value: ApprovalFilters;
  onChange: (next: ApprovalFilters) => void;
  /** Optional count of rows visible after filtering, rendered as an inline hint. */
  resultCount?: number;
}) {
  const agentOptions = deriveApprovalAgentOptions(rows);
  const isDefault = approvalFiltersAreDefault(value);

  return (
    <div className="rounded-lg border border-border bg-muted/20 p-4">
      <div className="grid gap-3 md:grid-cols-[1fr_1fr_1fr_auto] md:items-end">
        <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
          Status
          <select
            aria-label="Filter approvals by status"
            className={SELECT_CLASS}
            value={value.status}
            onChange={(event) =>
              onChange({ ...value, status: event.target.value as ApprovalStatusFilter })
            }
          >
            {STATUS_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>

        <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
          Risk
          <select
            aria-label="Filter approvals by risk level"
            className={SELECT_CLASS}
            value={value.risk}
            onChange={(event) =>
              onChange({ ...value, risk: event.target.value as ApprovalRiskFilter })
            }
          >
            {RISK_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>

        <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
          Agent
          <select
            aria-label="Filter approvals by agent"
            className={SELECT_CLASS}
            value={value.agent}
            onChange={(event) => onChange({ ...value, agent: event.target.value })}
          >
            <option value="all">All agents</option>
            {agentOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>

        <div className="flex items-center justify-end gap-3 text-xs text-muted-foreground">
          {typeof resultCount === "number" ? (
            <span className="tabular-nums">{resultCount} shown</span>
          ) : null}
          <button
            type="button"
            className="font-medium text-foreground underline underline-offset-4 disabled:cursor-default disabled:text-muted-foreground disabled:no-underline"
            onClick={() => onChange(DEFAULT_APPROVAL_FILTERS)}
            disabled={isDefault}
          >
            Reset
          </button>
        </div>
      </div>
    </div>
  );
}
