// READ-ONLY live-DB query helper for the schema review.
// Usage: node --env-file=.env scripts/db-q.mjs "select ..."
// Refuses anything that isn't a single read-only statement. Never mutates.
import { assertReadOnlyDbQueryV1 } from "../packages/core/dist/index.js";

// Inlined, not imported from ./lane-db-hint.mjs: the harness trusts this helper by its pinned sha256
// (DB_QUERY_SCRIPT_SHA256), so it must not pull in an unpinned sibling module. Keep the text below
// identical to lane-db-hint.mjs; scripts/lane-db-hint.test.mjs checks that.
const FLEET_LANE_ENV_MARKERS = ["SERAI_FLEET_MANIFEST", "SERAI_LANE_ROLE", "SERAI_LANE_CLAIMS"];
const FLEET_LANE_DB_HINT =
  "Fleet lanes never load an env file. Run read-only DB checks through the hub, which resolves its own " +
  "credentials behind approval: `hub invoke-host-command --input '<db-q request>' --json` (off on most hosts). " +
  "If it answers host_command_runtime_unavailable or waits on approval, put the query you need in your final report instead.";
function isFleetLaneEnv(env = process.env) {
  return FLEET_LANE_ENV_MARKERS.some((name) => typeof env[name] === "string" && env[name].trim().length > 0);
}
function missingDbEnvHint(humanHint, env = process.env) {
  return isFleetLaneEnv(env) ? FLEET_LANE_DB_HINT : humanHint;
}

function shellQuote(value) {
  if (value === "") return "''";
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/u.test(value)) return value;
  return `'${value.replace(/'/gu, `'"'"'`)}'`;
}

const sql = process.argv[2];
if (!sql) { console.error("usage: db-q.mjs \"select ...\""); process.exit(2); }
try {
  assertReadOnlyDbQueryV1(sql);
} catch (error) {
  console.error(`REFUSED: read-only helper; ${error instanceof Error ? error.message : String(error)}`);
  process.exit(3);
}
const ref = process.env.SUPABASE_PROJECT_REF;
const tok = process.env.SUPABASE_ACCESS_TOKEN;
if (!ref || !tok) {
  const configPathKey = ["SERAI", "HOST", "ENV", "FILE"].join("_");
  const configPathValue = process.env[configPathKey];
  // A fleet lane never gets an --env-file recipe, whatever pointer its env carries (INJ-2 / F5).
  if (configPathValue && !isFleetLaneEnv()) {
    const configPath = configPathValue.trim();
    console.error(
      `missing required database configuration. Re-run as: node ${shellQuote(`--env-file=${configPath}`)} scripts/db-q.mjs "select ..."`
    );
    process.exit(1);
  }
  // A detached fleet lane worktree has no `.env` (untracked, never copied in). Name
  // the main checkout's env file the lane was handed instead of a bare "missing".
  const hint = missingDbEnvHint(process.env.SERAI_HOST_ENV_FILE
    ? `Re-run as: node --env-file=${process.env.SERAI_HOST_ENV_FILE} scripts/db-q.mjs "select ..."`
    : 'Re-run as: node --env-file=<abs path to the main checkout .env> scripts/db-q.mjs "select ..." (fleet lanes are never given an env file; they run read-only DB checks through `hub invoke-host-command`).');
  console.error(`missing SUPABASE_PROJECT_REF / SUPABASE_ACCESS_TOKEN. ${hint}`);
  process.exit(1);
}
const r = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
  method: "POST",
  headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
  body: JSON.stringify({ query: sql, read_only: true }),
});
const text = await r.text();
if (r.status >= 300) { console.error(`query ${r.status}: ${text}`); process.exit(1); }
console.log(text);
