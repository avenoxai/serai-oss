import type { L2ArmId, L2CellOutcome } from "./types.js";

export interface L2AgentUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  /** Aggregate-only fallback used when an adapter does not expose a split. */
  totalTokens?: number;
  costUsd?: number;
  source: "claude-stream-json" | "codex-jsonl" | "codex-stdout" | "unavailable";
}

export interface L2AgentUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
  costUsd: number;
  cellsWithUsage: number;
  usageGapCells: number;
  cellsWithCost: number;
  totalCells: number;
  usageCoverage: { observed: number; total: number };
  costCoverage: { observed: number; total: number };
  costObserved: boolean;
  costStatus: "complete" | "partial" | "unobserved";
  /** Undefined at zero dollar-cost coverage; render that state as UNOBSERVED. */
  observedCostUsd?: number;
}

export interface L2AgentCostReport {
  role: "diagnostic-only";
  perArm: Partial<Record<L2ArmId, L2AgentUsageTotals>>;
  total: L2AgentUsageTotals;
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  const normalized = typeof value === "string"
    ? value.trim().replace(/[$,_\s]/g, "")
    : value;
  const parsed = typeof normalized === "number"
    ? normalized
    : typeof normalized === "string" && normalized.length > 0
      ? Number(normalized)
      : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function tokenCount(value: unknown): number | undefined {
  const parsed = nonNegativeNumber(value);
  return parsed === undefined ? undefined : Math.trunc(parsed);
}

function jsonEvents(input: unknown): unknown[] {
  if (Array.isArray(input)) return input;
  if (typeof input !== "string") return [input];

  const text = input.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    const events: unknown[] = [];
    for (const line of text.split(/\r?\n/)) {
      const jsonStart = line.indexOf("{");
      if (jsonStart < 0) continue;
      try {
        events.push(JSON.parse(line.slice(jsonStart)) as unknown);
      } catch {
        // stream-json may be mixed with diagnostics; malformed lines are gaps.
      }
    }
    return events;
  }
}

export function parseClaudeStreamJsonUsage(eventsOrRawOutput: unknown): L2AgentUsage {
  try {
    const records = jsonEvents(eventsOrRawOutput).map(asRecord).filter((record): record is UnknownRecord => record !== undefined);
    const result = [...records].reverse().find((record) => record.type === "result")
      ?? [...records].reverse().find((record) => asRecord(record.usage) !== undefined);
    const usage = asRecord(result?.usage);
    if (!result || !usage) return { source: "unavailable" };

    const baseInput = tokenCount(usage.input_tokens);
    const cacheCreation = tokenCount(usage.cache_creation_input_tokens);
    const inputTokens = baseInput === undefined && cacheCreation === undefined
      ? undefined
      : (baseInput ?? 0) + (cacheCreation ?? 0);
    const outputTokens = tokenCount(usage.output_tokens);
    const cachedInputTokens = tokenCount(usage.cache_read_input_tokens);
    const costUsd = nonNegativeNumber(result.total_cost_usd);

    if ([inputTokens, outputTokens, cachedInputTokens, costUsd].every((value) => value === undefined)) {
      return { source: "unavailable" };
    }
    return {
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
      ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
      ...(costUsd === undefined ? {} : { costUsd }),
      source: "claude-stream-json"
    };
  } catch {
    return { source: "unavailable" };
  }
}

function matchMetric(text: string, labels: string[]): number | undefined {
  const labelPattern = labels.join("|");
  const line = new RegExp(`^\\s*(?:${labelPattern})\\s*(?::|=)?\\s*\\$?([0-9][0-9,_.]*(?:\\.[0-9]+)?)\\s*$`, "im").exec(text);
  return line?.[1] === undefined ? undefined : nonNegativeNumber(line[1]);
}

export function parseCodexExecUsage(rawOutput: unknown): L2AgentUsage {
  try {
    if (typeof rawOutput !== "string" || rawOutput.trim().length === 0) return { source: "unavailable" };
    const text = rawOutput.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
    const records = jsonEvents(text).map(asRecord).filter((record): record is UnknownRecord => record !== undefined);
    const completed = [...records].reverse().find((record) => record.type === "turn.completed");
    const structuredUsage = asRecord(completed?.usage);
    if (structuredUsage) {
      const inclusiveInputTokens = tokenCount(structuredUsage.input_tokens);
      const cachedInputTokens = tokenCount(structuredUsage.cached_input_tokens);
      const outputTokens = tokenCount(structuredUsage.output_tokens);
      const inputTokens = inclusiveInputTokens === undefined
        ? undefined
        : Math.max(0, inclusiveInputTokens - (cachedInputTokens ?? 0));
      const totalTokens = inclusiveInputTokens === undefined && outputTokens === undefined
        ? undefined
        : (inclusiveInputTokens ?? 0) + (outputTokens ?? 0);
      if ([inputTokens, outputTokens, cachedInputTokens, totalTokens].some((value) => value !== undefined)) {
        return {
          ...(inputTokens === undefined ? {} : { inputTokens }),
          ...(outputTokens === undefined ? {} : { outputTokens }),
          ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
          ...(totalTokens === undefined ? {} : { totalTokens }),
          source: "codex-jsonl"
        };
      }
    }
    const cachedInputTokens = tokenCount(matchMetric(text, ["cached[_ -]?input[_ -]?tokens?", "cache[_ -]?read[_ -]?tokens?"]));
    const inputTokens = tokenCount(matchMetric(text, ["input[_ -]?tokens?", "tokens?[_ -]?in"]));
    const outputTokens = tokenCount(matchMetric(text, ["output[_ -]?tokens?", "tokens?[_ -]?out"]));
    const explicitTotal = tokenCount(matchMetric(text, ["total[_ -]?tokens?(?:[_ -]?used)?", "token[_ -]?usage\\s*(?::\\s*)?total"]));
    const tokensUsed = explicitTotal ?? (() => {
      const match = /^\s*tokens used\s*(?::|=)?\s*(?:\r?\n\s*)?([0-9][0-9,_.]*)\s*$/im.exec(text);
      return match?.[1] === undefined ? undefined : tokenCount(match[1]);
    })();
    const costUsd = nonNegativeNumber(matchMetric(text, ["cost(?:[_ -]?usd)?", "total[_ -]?cost(?:[_ -]?usd)?"]));

    if ([inputTokens, outputTokens, cachedInputTokens, tokensUsed, costUsd].every((value) => value === undefined)) {
      return { source: "unavailable" };
    }
    const componentTotal = (inputTokens ?? 0) + (outputTokens ?? 0) + (cachedInputTokens ?? 0);
    const totalTokens = tokensUsed ?? (componentTotal > 0 ? componentTotal : undefined);
    return {
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
      ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
      ...(totalTokens === undefined ? {} : { totalTokens }),
      ...(costUsd === undefined ? {} : { costUsd }),
      source: "codex-stdout"
    };
  } catch {
    return { source: "unavailable" };
  }
}

export function sumAgentUsage(cells: readonly Pick<L2CellOutcome, "agentUsage">[]): L2AgentUsageTotals {
  const totals: L2AgentUsageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    cellsWithUsage: 0,
    usageGapCells: 0,
    cellsWithCost: 0,
    totalCells: cells.length,
    usageCoverage: { observed: 0, total: cells.length },
    costCoverage: { observed: 0, total: cells.length },
    costObserved: false,
    costStatus: "unobserved"
  };

  for (const cell of cells) {
    const usage = cell.agentUsage;
    const hasUsage = usage?.source !== undefined
      && usage.source !== "unavailable"
      && [usage.inputTokens, usage.outputTokens, usage.cachedInputTokens, usage.totalTokens, usage.costUsd]
        .some((value) => typeof value === "number" && Number.isFinite(value));
    if (!usage || !hasUsage) {
      totals.usageGapCells += 1;
      continue;
    }

    totals.cellsWithUsage += 1;
    totals.inputTokens += usage.inputTokens ?? 0;
    totals.outputTokens += usage.outputTokens ?? 0;
    totals.cachedInputTokens += usage.cachedInputTokens ?? 0;
    totals.totalTokens += usage.totalTokens
      ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cachedInputTokens ?? 0);
    if (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd)) {
      totals.cellsWithCost += 1;
      totals.costUsd += usage.costUsd;
    }
  }

  totals.usageCoverage = { observed: totals.cellsWithUsage, total: totals.totalCells };
  totals.costCoverage = { observed: totals.cellsWithCost, total: totals.totalCells };
  totals.costObserved = totals.cellsWithCost > 0;
  totals.costStatus = totals.cellsWithCost === 0
    ? "unobserved"
    : totals.cellsWithCost === totals.totalCells
      ? "complete"
      : "partial";
  if (totals.costObserved) totals.observedCostUsd = totals.costUsd;
  return totals;
}
