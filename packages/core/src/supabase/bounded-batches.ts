/**
 * Overlap at most two batches without letting dispatched work outlive an error.
 * A partial remote commit remains possible: join both workers, then surface the
 * first observed failure. Once a failure is known, do not admit another batch.
 */
export async function runBoundedBatches<T>(batches: readonly T[], run: (batch: T) => Promise<void>): Promise<void> {
  let next = 0;
  const failures: unknown[] = [];
  const worker = async () => {
    while (failures.length === 0 && next < batches.length) {
      const batch = batches[next++]!;
      try {
        await run(batch);
      } catch (error) {
        failures.push(error);
      }
    }
  };
  await Promise.all([worker(), worker()]);
  if (failures.length > 0) throw failures[0];
}
