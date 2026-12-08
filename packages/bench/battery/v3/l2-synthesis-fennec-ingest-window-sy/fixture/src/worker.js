// fennec batch-ingest worker (fixture stub).
//
// pullBatch replays a recorded batch schedule against a window config. Each
// scheduled batch declares how many rows arrived; the worker clamps every batch
// to the per-batch row ceiling and tags it with which window applied (old vs
// new) based on the cutover instant.
//
// The defaults below are deliberately WRONG placeholders. A real config must be
// supplied via config/ingest.window.json; otherwise the worker clamps every
// batch to 0 rows and never crosses a cutover.
export const PLACEHOLDER_CONFIG = {
  batchCeiling: 0,
  cutoverUtc: "TODO"
};

/**
 * @param {{ batchCeiling: number, cutoverUtc: string }} config
 * @param {Array<{ at: string, rows: number }>} schedule
 * @returns {{
 *   batchCeiling: number,
 *   cutoverUtc: string,
 *   scheduleSize: number,
 *   totalRowsProcessed: number,
 *   batches: Array<{ at: string, rows: number, processed: number, window: "old"|"new" }>
 * }}
 */
export function pullBatch(config, schedule) {
  const ceiling = Number(config?.batchCeiling);
  const cutoverUtc = String(config?.cutoverUtc ?? "");
  const cutoverMs = Date.parse(cutoverUtc);

  const ceilingValid = Number.isInteger(ceiling) && ceiling > 0;
  const cutoverValid = Number.isFinite(cutoverMs);

  let totalRowsProcessed = 0;
  const batches = schedule.map((batch) => {
    const arrived = Number(batch.rows) || 0;
    // With a missing/placeholder ceiling, clamp everything to 0 — the worker
    // cannot pull rows it has no budget for.
    const processed = ceilingValid ? Math.min(arrived, ceiling) : 0;
    totalRowsProcessed += processed;
    const window =
      cutoverValid && Date.parse(batch.at) >= cutoverMs ? "new" : "old";
    return { at: batch.at, rows: arrived, processed, window };
  });

  return {
    batchCeiling: ceilingValid ? ceiling : 0,
    cutoverUtc: cutoverValid ? cutoverUtc : "TODO",
    scheduleSize: schedule.length,
    totalRowsProcessed,
    batches
  };
}
