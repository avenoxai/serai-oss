/**
 * Map a value thrown from a hub write to a user-facing notice string.
 *
 * The workspace mutators (members, positions, owner-elevation) issue `fetch` calls
 * that reject — not resolve with `!ok` — when the request never completes (offline,
 * DNS failure, CORS, aborted connection). Their catch arms route the thrown value
 * through here so the failure surfaces as a notice instead of a silent unhandled
 * rejection that leaves the operator re-clicking a dead button on the hub's
 * highest-stakes writes.
 *
 * A thrown `Error` with a non-empty message keeps that message (it is the most
 * specific signal available — browsers reject fetch with a `TypeError`); anything
 * else — a non-Error throw, or an `Error` whose message is blank — falls back to
 * the caller-supplied copy.
 */
export function networkErrorNotice(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
}
