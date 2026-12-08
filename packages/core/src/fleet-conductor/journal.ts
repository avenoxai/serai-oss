import { conductorReduce, createInitialConductorState } from "./reducer.js";
import type { ConductorJournalEntry, ConductorJournalReplay, ConductorPolicy } from "./types.js";

// The journal is the conductor's only durable memory: an append-only JSONL file
// under .serai/cache/fleets/<group>/ (local supervision state — never a hub
// resource, reconstructable in principle from hub rows + process metadata).
// Resume = fold the recorded events through the same pure reducer. Effects and
// effect-results are recorded for audit but NEVER replayed — on resume the
// shell reconciles pending work from the folded state against live facts
// (process table, hub rows) instead of re-firing stale instructions.

export function encodeConductorJournalEntry(entry: ConductorJournalEntry): string {
  return JSON.stringify(entry);
}

export function decodeConductorJournalLine(line: string): ConductorJournalEntry | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1) return undefined;
  if (
    record.kind !== "meta" &&
    record.kind !== "generation" &&
    record.kind !== "event" &&
    record.kind !== "effect" &&
    record.kind !== "effect-result" &&
    record.kind !== "program-call"
  ) {
    return undefined;
  }
  return parsed as ConductorJournalEntry;
}

/**
 * Fold a journal back into conductor state. Lenient by design — a conductor can
 * die mid-write, so a corrupt line is a warning, not a failure (the tail line
 * especially: partial writes are the expected crash artifact). Determinism note:
 * effects emitted during the refold are discarded; only recorded events shape
 * the state.
 */
export function replayConductorJournal(lines: readonly string[], fallbackPolicy?: ConductorPolicy): ConductorJournalReplay {
  const warnings: string[] = [];
  let meta: Extract<ConductorJournalEntry, { kind: "meta" }> | undefined;
  let state: ConductorJournalReplay["state"];
  let policy = fallbackPolicy;
  let eventCount = 0;

  const meaningful = lines.map((line, index) => ({ line, index })).filter(({ line }) => line.trim().length > 0);
  meaningful.forEach(({ line, index }, position) => {
    const entry = decodeConductorJournalLine(line);
    if (!entry) {
      warnings.push(
        position === meaningful.length - 1
          ? `journal line ${index + 1}: corrupt tail line ignored (likely a crash mid-write)`
          : `journal line ${index + 1}: corrupt line ignored`
      );
      return;
    }
    if (entry.kind === "meta") {
      if (meta) {
        warnings.push(`journal line ${index + 1}: duplicate meta entry ignored`);
        return;
      }
      meta = entry;
      policy = entry.policy;
      state = createInitialConductorState(entry.group);
      return;
    }
    if (entry.kind !== "event") return; // generation/effects/results/program calls are audit color.
    if (!state || !policy) {
      warnings.push(`journal line ${index + 1}: event before meta ignored`);
      return;
    }
    state = conductorReduce(state, entry.event, policy).state;
    eventCount += 1;
  });

  return { meta, state, eventCount, warnings };
}
