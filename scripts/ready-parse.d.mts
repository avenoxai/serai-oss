/**
 * Types for scripts/ready-parse.mjs — the single readiness contract shared by scripts/deploy.sh,
 * .github/workflows/ready-probe.yml, and the test suites. Mirrors the JS exports; keep in sync.
 */

export type ReadyReason =
  | "ok"
  | "unreachable"
  | "timeout"
  | "http-status"
  | "empty-body"
  | "malformed-json"
  | "not-an-object"
  | "unsupported-schema"
  | "legacy-schema-rejected"
  | "status-not-ready"
  | "database-not-ok";

export interface ReadyVerdict {
  readonly ok: boolean;
  readonly reason: ReadyReason;
  readonly httpStatus: number | null;
  readonly schemaVersion: string | null;
  readonly status: string | null;
  readonly databaseKind: string | null;
  readonly legacy: boolean;
  readonly detail: string | null;
  readonly summary: string;
}

export interface LegacyUnversionedCompat {
  readonly enabled: boolean;
  readonly openedOn: string;
  readonly reviewBy: string;
  readonly exitCriterion: string;
  readonly removal: string;
}

export declare const READY_SCHEMA_VERSION: string;
export declare const SUPPORTED_SCHEMA_VERSIONS: readonly string[];
export declare const REQUIRED_HTTP_STATUS: number;
export declare const REQUIRED_STATUS: string;
export declare const REQUIRED_DATABASE_KIND: string;
export declare const LEGACY_UNVERSIONED_COMPAT: LegacyUnversionedCompat;
export declare const READY_REASONS: Readonly<Record<string, ReadyReason>>;
export declare const DIAGNOSTIC_FIELD_MAX: number;
export declare const DEFAULT_PROBE_TIMEOUT_MS: number;

export declare function boundedDiagnostic(value: unknown): string;
export declare function formatVerdict(value: Omit<ReadyVerdict, "summary">): string;
export declare function evaluateReadyPayload(input?: {
  httpStatus?: unknown;
  body?: unknown;
  allowLegacyUnversioned?: boolean;
}): ReadyVerdict;
export declare function probeReady(options?: {
  url?: string;
  timeoutMs?: number;
  allowLegacyUnversioned?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<ReadyVerdict>;
export declare function parseCliArgs(argv: readonly string[]): Record<string, unknown>;
export declare function runCli(
  argv: readonly string[],
  io?: {
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
    readInput?: () => string;
  }
): Promise<number>;
