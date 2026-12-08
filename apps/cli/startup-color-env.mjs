/**
 * Node gives FORCE_COLOR precedence over NO_COLOR and emits a warning when both
 * are present. Agent harnesses commonly export FORCE_COLOR while machine callers
 * set NO_COLOR, so resolve that conflict before a CLI loader or formatter sees it.
 */
if (process.env.NO_COLOR !== undefined && process.env.FORCE_COLOR !== undefined) {
  delete process.env.FORCE_COLOR;
}
