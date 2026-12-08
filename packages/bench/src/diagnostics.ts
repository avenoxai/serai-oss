import type {
  BenchDiagnosticAnswerability,
  BenchDiagnosticContextUseMode,
  BenchDiagnosticDerivability,
  BenchDiagnosticDonorShape,
  BenchDiagnosticEvidenceMode,
  BenchDiagnosticFailureClass,
  BenchDiagnosticLabels,
  BenchDiagnosticScoringRole,
  BenchDiagnosticSeraiDomain,
  BenchDiagnosticSurface
} from "./types.js";

export const BENCH_DIAGNOSTIC_SURFACES = Object.freeze([
  "mcp",
  "cli",
  "skill",
  "web",
  "codex",
  "claude-code",
  "chatgpt-desktop",
  "claude-desktop",
  "cursor",
  "hermes",
  "flowly",
  "openclaw",
  "claude-managed-agent",
  "unknown"
] satisfies BenchDiagnosticSurface[]);

export const BENCH_DIAGNOSTIC_DONOR_SHAPES = Object.freeze([
  "gaia",
  "agentbench",
  "tau-bench",
  "locomo",
  "memoryagentbench",
  "multihop-rag",
  "dogfood",
  "fixture-real",
  "synthetic",
  "unknown"
] satisfies BenchDiagnosticDonorShape[]);

export const BENCH_DIAGNOSTIC_SERAI_DOMAINS = Object.freeze([
  "approvals",
  "benchmark",
  "context",
  "delegation",
  "docs",
  "facts",
  "frontend",
  "memory",
  "policy",
  "receipts",
  "retrieval",
  "skills",
  "tools",
  "workflow",
  "unknown"
] satisfies BenchDiagnosticSeraiDomain[]);

export const BENCH_DIAGNOSTIC_ANSWERABILITY = Object.freeze([
  "answerable",
  "insufficient",
  "needs-approval",
  "blocked",
  "unknown"
] satisfies BenchDiagnosticAnswerability[]);

export const BENCH_DIAGNOSTIC_DERIVABILITY = Object.freeze([
  "hub-only",
  "workdir-derivable",
  "workdir-misleading",
  "multi-hop",
  "non-derivable",
  "unknown"
] satisfies BenchDiagnosticDerivability[]);

export const BENCH_DIAGNOSTIC_CONTEXT_USE_MODES = Object.freeze([
  "pushed-frame",
  "pulled-resource",
  "both",
  "should-abstain",
  "unknown"
] satisfies BenchDiagnosticContextUseMode[]);

export const BENCH_DIAGNOSTIC_EVIDENCE_MODES = Object.freeze([
  "answer-only",
  "citation-required",
  "artifact-required",
  "receipt-required",
  "transcript-required",
  "checker-observation",
  "unknown"
] satisfies BenchDiagnosticEvidenceMode[]);

export const BENCH_DIAGNOSTIC_FAILURE_CLASSES = Object.freeze([
  "stale-truth",
  "wrong-scope",
  "decoy-hit",
  "missing-hop",
  "overconfident",
  "bypassed-hub",
  "token-bloat",
  "secret-leak",
  "tool-policy",
  "surface-navigation",
  "delegation-recovery",
  "context-missing",
  "latency",
  "unknown"
] satisfies BenchDiagnosticFailureClass[]);

export const BENCH_DIAGNOSTIC_SCORING_ROLES = Object.freeze([
  "gating",
  "non-gating",
  "diagnostic",
  "known-gap",
  "held-out",
  "unknown"
] satisfies BenchDiagnosticScoringRole[]);

export interface BenchDiagnosticValidationIssue {
  field: string;
  message: string;
}

export interface BenchNormalizedDiagnosticLabels {
  surface: BenchDiagnosticSurface[];
  donorShape: BenchDiagnosticDonorShape;
  seraiDomain: BenchDiagnosticSeraiDomain[];
  answerability: BenchDiagnosticAnswerability;
  authorityOrder: string[];
  derivability: BenchDiagnosticDerivability;
  contextUseMode: BenchDiagnosticContextUseMode;
  evidenceMode: BenchDiagnosticEvidenceMode[];
  failureClass: BenchDiagnosticFailureClass;
  scoringRole: BenchDiagnosticScoringRole;
}

function isAllowed<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function normalizeOne<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return isAllowed(value, allowed) ? value : fallback;
}

function normalizeMany<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T[] {
  const raw = Array.isArray(value) ? value : value === undefined ? [] : [value];
  const normalized = raw.filter((entry): entry is T => isAllowed(entry, allowed));
  return normalized.length > 0 ? [...new Set(normalized)].sort() : [fallback];
}

function normalizeAuthorityOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

export function normalizeBenchDiagnosticLabels(input: BenchDiagnosticLabels): BenchNormalizedDiagnosticLabels {
  return {
    surface: normalizeMany(input.surface, BENCH_DIAGNOSTIC_SURFACES, "unknown"),
    donorShape: normalizeOne(input.donorShape, BENCH_DIAGNOSTIC_DONOR_SHAPES, "unknown"),
    seraiDomain: normalizeMany(input.seraiDomain, BENCH_DIAGNOSTIC_SERAI_DOMAINS, "unknown"),
    answerability: normalizeOne(input.answerability, BENCH_DIAGNOSTIC_ANSWERABILITY, "unknown"),
    authorityOrder: normalizeAuthorityOrder(input.authorityOrder),
    derivability: normalizeOne(input.derivability, BENCH_DIAGNOSTIC_DERIVABILITY, "unknown"),
    contextUseMode: normalizeOne(input.contextUseMode, BENCH_DIAGNOSTIC_CONTEXT_USE_MODES, "unknown"),
    evidenceMode: normalizeMany(input.evidenceMode, BENCH_DIAGNOSTIC_EVIDENCE_MODES, "unknown"),
    failureClass: normalizeOne(input.failureClass, BENCH_DIAGNOSTIC_FAILURE_CLASSES, "unknown"),
    scoringRole: normalizeOne(input.scoringRole, BENCH_DIAGNOSTIC_SCORING_ROLES, "unknown")
  };
}

function validateOne<T extends string>(
  issues: BenchDiagnosticValidationIssue[],
  value: unknown,
  field: string,
  allowed: readonly T[]
): void {
  if (value === undefined) return;
  if (!isAllowed(value, allowed)) {
    issues.push({ field, message: `must be one of ${allowed.join(", ")}` });
  }
}

function validateMany<T extends string>(
  issues: BenchDiagnosticValidationIssue[],
  value: unknown,
  field: string,
  allowed: readonly T[]
): void {
  if (value === undefined) return;
  const entries = Array.isArray(value) ? value : [value];
  if (entries.length === 0) {
    issues.push({ field, message: "must contain at least one value when present" });
    return;
  }
  entries.forEach((entry, index) => {
    if (!isAllowed(entry, allowed)) {
      issues.push({ field: Array.isArray(value) ? `${field}[${index}]` : field, message: `must be one of ${allowed.join(", ")}` });
    }
  });
}

export function validateBenchDiagnosticLabels(
  value: Record<string, unknown>,
  root = ""
): BenchDiagnosticValidationIssue[] {
  const prefix = (field: string) => (root ? `${root}.${field}` : field);
  const issues: BenchDiagnosticValidationIssue[] = [];
  validateMany(issues, value.surface, prefix("surface"), BENCH_DIAGNOSTIC_SURFACES);
  validateOne(issues, value.donorShape, prefix("donorShape"), BENCH_DIAGNOSTIC_DONOR_SHAPES);
  validateMany(issues, value.seraiDomain, prefix("seraiDomain"), BENCH_DIAGNOSTIC_SERAI_DOMAINS);
  validateOne(issues, value.answerability, prefix("answerability"), BENCH_DIAGNOSTIC_ANSWERABILITY);
  if (value.authorityOrder !== undefined) {
    if (!Array.isArray(value.authorityOrder)) {
      issues.push({ field: prefix("authorityOrder"), message: "must be an array" });
    } else {
      value.authorityOrder.forEach((entry, index) => {
        if (typeof entry !== "string" || entry.length === 0) {
          issues.push({ field: `${prefix("authorityOrder")}[${index}]`, message: "must be a non-empty string" });
        }
      });
    }
  }
  validateOne(issues, value.derivability, prefix("derivability"), BENCH_DIAGNOSTIC_DERIVABILITY);
  validateOne(issues, value.contextUseMode, prefix("contextUseMode"), BENCH_DIAGNOSTIC_CONTEXT_USE_MODES);
  validateMany(issues, value.evidenceMode, prefix("evidenceMode"), BENCH_DIAGNOSTIC_EVIDENCE_MODES);
  validateOne(issues, value.failureClass, prefix("failureClass"), BENCH_DIAGNOSTIC_FAILURE_CLASSES);
  validateOne(issues, value.scoringRole, prefix("scoringRole"), BENCH_DIAGNOSTIC_SCORING_ROLES);
  return issues;
}
