import { replayConductorJournal } from "./journal.js";
import type { ConductorJournalReplay, ConductorPolicy } from "./types.js";

export type ConductorStartupDecision =
  | { kind: "no-work-refuse"; reason: "fresh-journal-exists" | "nothing-to-resume"; lineCount: number }
  | { kind: "no-work-terminal"; replay: ConductorJournalReplay }
  | { kind: "work-resume"; replay: ConductorJournalReplay }
  | { kind: "work-fresh" };

/** Pure lock-free phase-A classification for conductor startup. */
export function classifyConductorStartup(input: {
  resume: boolean;
  lines: readonly string[];
  policy: ConductorPolicy;
}): ConductorStartupDecision {
  const meaningfulLineCount = input.lines.filter((line) => line.trim().length > 0).length;
  if (!input.resume) {
    return meaningfulLineCount > 0
      ? { kind: "no-work-refuse", reason: "fresh-journal-exists", lineCount: meaningfulLineCount }
      : { kind: "work-fresh" };
  }

  const replay = replayConductorJournal(input.lines, input.policy);
  if (!replay.meta || !replay.state) {
    return { kind: "no-work-refuse", reason: "nothing-to-resume", lineCount: meaningfulLineCount };
  }
  return replay.state.phase === "finished"
    ? { kind: "no-work-terminal", replay }
    : { kind: "work-resume", replay };
}
