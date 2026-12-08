import type {
  L2ArmId,
  L2CellOutcome,
  L2GroundTruthReadReport,
  L2TaskSpec
} from "./types.js";

const ANSI_ESCAPE_RE = /\u001b\[[0-?]*[ -\/]*[@-~]/g;
const SHELL_READ_RE = /(?:^|[;&|]\s*|["']\s*|\b(?:then|do)\s+)(?:command\s+)?(?:cat|sed|rg|grep|head|tail|less|more|bat|nl|awk|jq|cut|perl|python\d*|node|ruby)\b/i;
const READ_TOOL_NAMES = new Set(["read", "read_file", "readfile"]);
const COMMAND_KEYS = new Set(["command", "cmd", "command_line", "script"]);
const PATH_KEYS = ["file_path", "path", "filename"] as const;

interface TraceReadOperation {
  kind: "command" | "read-tool";
  value: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function collectStructuredOperations(value: unknown, operations: TraceReadOperation[]): boolean {
  if (Array.isArray(value)) {
    return value.reduce((covered, entry) => collectStructuredOperations(entry, operations) || covered, false);
  }
  if (!isRecord(value)) return false;

  let covered = value.type === "tool_use" || value.type === "function_call" || value.type === "command_execution";
  const toolName = typeof value.name === "string" ? value.name.toLowerCase() : undefined;
  if (toolName && READ_TOOL_NAMES.has(toolName) && isRecord(value.input)) {
    const toolInput = value.input;
    covered = true;
    const path = PATH_KEYS.map((key) => toolInput[key]).find((entry) => typeof entry === "string");
    if (typeof path === "string") operations.push({ kind: "read-tool", value: path });
  }
  for (const [key, entry] of Object.entries(value)) {
    if (COMMAND_KEYS.has(key) && typeof entry === "string") {
      covered = true;
      operations.push({ kind: "command", value: entry });
      continue;
    }
    covered = collectStructuredOperations(entry, operations) || covered;
  }
  return covered;
}

function looksLikeCommandTrace(line: string): boolean {
  return /^(?:\s*(?:\$|>|exec\b|command\b|running\b|ran\b)|\s*\/(?:usr\/)?bin\/(?:ba|z|fi)?sh\b|\s*(?:bash|zsh|fish|sh)\s+-)/i.test(line);
}

function collectTranscriptOperations(transcript: string): { covered: boolean; operations: TraceReadOperation[] } {
  const operations: TraceReadOperation[] = [];
  let covered = false;
  let previousWasExec = false;
  for (const rawLine of transcript.replace(ANSI_ESCAPE_RE, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      covered = collectStructuredOperations(JSON.parse(line), operations) || covered;
    } catch {
      // Codex exec emits a human trace rather than JSONL; inspect only command-shaped lines.
    }
    const commandLine = previousWasExec || looksLikeCommandTrace(line);
    if (commandLine) {
      covered = true;
      operations.push({ kind: "command", value: line });
    }
    previousWasExec = /^exec\s*$/i.test(line);
  }
  return { covered, operations };
}

function normalizePath(value: string): string {
  return value.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+/g, "/");
}

function operationTargetsPath(operation: TraceReadOperation, relativePath: string): boolean {
  const target = normalizePath(relativePath);
  const value = normalizePath(operation.value);
  const escapedTarget = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pathToken = new RegExp(`(?:^|[\\s"'=:/])(?:\\./)?${escapedTarget}(?=$|[\\s"';&|])`);
  if (!pathToken.test(value)) {
    return false;
  }
  return operation.kind === "read-tool" || SHELL_READ_RE.test(value);
}

/**
 * Scan the adapter's ordered tool transcript. The adapters emit their final
 * answer only after tool execution has completed, so a read operation in this
 * trace necessarily precedes the final answer even when Codex concatenates
 * stdout and stderr at process close.
 */
export function observeGroundTruthRead(input: {
  transcript: string;
  groundTruthFiles?: readonly string[];
}): boolean | null {
  const groundTruthFiles = input.groundTruthFiles?.filter(Boolean) ?? [];
  if (groundTruthFiles.length === 0 || !input.transcript.trim()) return null;
  const trace = collectTranscriptOperations(input.transcript);
  if (!trace.covered) return null;
  return trace.operations.some((operation) =>
    groundTruthFiles.some((relativePath) => operationTargetsPath(operation, relativePath))
  );
}

export function buildGroundTruthReadReport(
  cells: readonly L2CellOutcome[],
  tasks: readonly L2TaskSpec[],
  arms: readonly L2ArmId[]
): L2GroundTruthReadReport {
  const eligibleTaskIds = new Set(
    tasks.filter((task) => (task.groundTruthFiles?.length ?? 0) > 0).map((task) => task.taskId)
  );
  const traceGapCells: string[] = [];
  const perArm: L2GroundTruthReadReport["perArm"] = {};
  for (const arm of arms) {
    const eligible = cells.filter((cell) =>
      cell.arm === arm && cell.outcome !== "infra-failure" && eligibleTaskIds.has(cell.taskId)
    );
    const observed = eligible.filter((cell) => typeof cell.groundTruthReadObserved === "boolean");
    const gaps = eligible.filter((cell) => typeof cell.groundTruthReadObserved !== "boolean");
    traceGapCells.push(...gaps.map((cell) => cell.cellId));
    perArm[arm] = {
      ...(observed.length > 0
        ? { readRate: observed.filter((cell) => cell.groundTruthReadObserved === true).length / observed.length }
        : {}),
      eligibleCells: eligible.length,
      observedCells: observed.length,
      traceUnavailableCells: gaps.length
    };
  }
  return { role: "diagnostic-only", perArm, traceGapCells: traceGapCells.sort() };
}
