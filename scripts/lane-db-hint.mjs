// INJ-2 / review F5: what the read-only DB helpers (db-q.mjs, check-migration-content-drift.mjs,
// check-embedding-space.mjs) say when credentials are missing.
//
// A human gets the --env-file recipe. A permission-skipped fleet lane must not: SEC-06 keeps the
// database credentials out of its environment, and teaching it to load the main checkout's `.env`
// hands them straight back. A lane gets the hub-held route instead, and the report-the-query
// fallback for hosts where that route is off.

/** Env names buildLaneEnv exports into every fleet lane (apps/cli/src/fleet-supervisor.ts). */
export const FLEET_LANE_ENV_MARKERS = Object.freeze(["SERAI_FLEET_MANIFEST", "SERAI_LANE_ROLE", "SERAI_LANE_CLAIMS"]);

export const FLEET_LANE_DB_HINT =
  "Fleet lanes never load an env file. Run read-only DB checks through the hub, which resolves its own " +
  "credentials behind approval: `hub invoke-host-command --input '<db-q request>' --json` (off on most hosts). " +
  "If it answers host_command_runtime_unavailable or waits on approval, put the query you need in your final report instead.";

export function isFleetLaneEnv(env = process.env) {
  return FLEET_LANE_ENV_MARKERS.some((name) => typeof env[name] === "string" && env[name].trim().length > 0);
}

/** The lane hint inside a fleet lane, else the caller's human recipe. */
export function missingDbEnvHint(humanHint, env = process.env) {
  return isFleetLaneEnv(env) ? FLEET_LANE_DB_HINT : humanHint;
}
