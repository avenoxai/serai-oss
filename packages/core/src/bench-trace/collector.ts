import { randomUUID } from "node:crypto";
import type {
  BenchTraceCollector,
  BenchTraceCollectorOptions,
  BenchTraceDraft,
  BenchTraceRecord
} from "./types.js";

export const BENCH_TRACE_TUNING_NOT_CONSUMED = "not-consumed";

const NOOP_COLLECTOR: BenchTraceCollector = {
  enabled: false,
  emit: () => undefined,
  drain: () => []
};

/** The default everywhere capture is not explicitly enabled — zero allocation, zero retention. */
export function createNoopBenchTraceCollector(): BenchTraceCollector {
  return NOOP_COLLECTOR;
}

/**
 * Buffering collector: stamps id + version metadata at emit time, holds records
 * until the host drains them into a store after the operation completes.
 * Sampling decides per-emit so a sessions-worth of traces stays internally
 * consistent only at rate 1; partial sampling is for volume control, not replay.
 */
export function createBufferingBenchTraceCollector(options: BenchTraceCollectorOptions = {}): BenchTraceCollector {
  const tuningVersion = options.tuningProvenance?.kind === "consumed"
    ? options.tuningProvenance.tuningVersion
    : options.tuningProvenance?.kind === "not-consumed"
      ? BENCH_TRACE_TUNING_NOT_CONSUMED
      : options.tuningVersion ?? "default";
  const codeVersion = options.codeVersion ?? "dev";
  const sessionRef = options.sessionRef;
  const sampleRate = options.sampleRate ?? 1;
  if (!Number.isFinite(sampleRate) || sampleRate < 0 || sampleRate > 1) {
    throw new RangeError("Bench trace sampleRate must be a finite number between 0 and 1.");
  }
  const random = options.random ?? Math.random;
  const idFactory = options.idFactory ?? randomUUID;
  const buffer: BenchTraceRecord[] = [];
  return {
    enabled: true,
    emit(draft: BenchTraceDraft): void {
      if (sampleRate <= 0) return;
      if (sampleRate < 1 && random() >= sampleRate) return;
      // Host session handle fills only when the draft did not set its own
      // (hook.decision carries the real sessionId and must be preserved).
      buffer.push({
        ...draft,
        sessionRef: draft.sessionRef ?? sessionRef,
        id: idFactory(),
        tuningVersion: draft.tuningVersion ?? tuningVersion,
        codeVersion
      });
    },
    drain(): BenchTraceRecord[] {
      return buffer.splice(0, buffer.length);
    }
  };
}

/** Resolve the capture switch the way hosts should: explicit option beats env. */
export function benchTraceCaptureEnabled(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  if (typeof process === "undefined") return false;
  return process.env.SERAI_BENCH_TRACE === "1";
}
