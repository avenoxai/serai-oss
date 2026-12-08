// Live "one embedding space" attestation for skill vectors (OD4, DESIGN §14 N31).
//
// WHY THIS IS A SCRIPT AND NOT A TEST
// Skill vectors live in two tables with two column shapes:
//   - `skills_embeddings`        — the federated mirror; flat `embedding_model` / `embedding_dimensions`.
//   - `skill_candidates`         — `embedding` + jsonb `embedding_metadata`
//                                 {provider, model, inputVersion, dims}. THIS is the space
//                                 skill-find ranks in; the mirror is not.
// Proving there is exactly ONE space needs the live distributions, and the hermetic vitest suite
// has no credentials and must never mock a real database call (CLAUDE.md test discipline). So the
// guard splits in two: `packages/core/test/skill-embedding-space.test.ts` pins the in-process
// semantics (both guards' null behaviour + canonicalization), and this operator-run script pins the
// live rows. It is deliberately NOT wired into `pnpm test` and not registered anywhere else.
//
// WHAT A SECOND SPACE COSTS
// The ANN path requires byte-exact equality on all four metadata fields (migration
// 20260705000100, the four `coalesce(... ->> ...) = arg_...` predicates). A query built in a
// different space than the stored rows matches NOTHING and raises NO error: recall drops to zero
// and skill-find silently degrades to flat lexical ties. A metadata-less row is worse than wrong —
// the ANN guard excludes it while the in-process cosine guard compares it against any space on
// shape alone (`embeddingMetadataMismatchReason` returns undefined when either side is absent).
// That divergence is pinned deliberately; count (c) below is the gate on tightening it.
//
// USAGE
//   node --env-file=.env scripts/check-embedding-space.mjs
//   node scripts/check-embedding-space.mjs --help
// Read-only by construction: every statement is passed through the same `assertReadOnlyDbQueryV1`
// guard `scripts/db-q.mjs` uses, and each request sets Supabase `read_only: true`.
//
// EXIT CODES
//   0  every attested distribution is a single tuple equal to the pin, and no metadata-less rows.
//   1  drift: >1 tuple in either distribution, a tuple that differs from the pin, a null
//      `embedding_model`, any `embedding`-without-`embedding_metadata` row, or nothing attested
//      at all (both distributions empty — "never ran" must never read as green).
//   2  configuration error: no env file / missing credentials (same refusal shape as db-q.mjs,
//      distinct code so a refusal can never be mistaken for clean drift).
//
// The classify core below is PURE and exported so the offline suite can prove the verdicts
// without ever touching a live database; importing this module never runs the live path.

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// W4D-2: both symbols come off the package barrel. The pin used to be reached by a deep import
// into `dist/skill-forge/` — a path the package `exports` map does not publish, so only a consumer
// living in this tree could do it, and anyone else had to restate the tuple. Restating it is
// exactly the drift this script exists to catch, so the pin is published instead. The script still
// reads THE constant; it never carries a copy.
import { assertReadOnlyDbQueryV1, PINNED_SKILL_EMBEDDING_SPACE } from "../packages/core/dist/index.js";
import { missingDbEnvHint } from "./lane-db-hint.mjs";

export const PIN = PINNED_SKILL_EMBEDDING_SPACE;

/** (a) mirror distribution. The mirror has no provider/inputVersion columns — model + dims only. */
export const MIRROR_DISTRIBUTION_SQL =
  "select embedding_model as model, embedding_dimensions as dims, count(*) as n " +
  "from skills_embeddings group by embedding_model, embedding_dimensions order by n desc";

/** (a) a null model is unattributable: it cannot be proven to be in any space. */
export const MIRROR_NULL_MODEL_SQL =
  "select count(*) as n from skills_embeddings where embedding_model is null";

/**
 * (b) ranked-space distribution over the four `embedding_metadata` keys. Scoped to rows that
 * actually carry a vector — a metadata row with no vector ranks nothing. Rows whose metadata is
 * absent are counted separately by (c) rather than folded in as a `(null,null,null,null)` tuple.
 */
export const CANDIDATE_DISTRIBUTION_SQL =
  "select embedding_metadata ->> 'provider' as provider, " +
  "embedding_metadata ->> 'model' as model, " +
  "embedding_metadata ->> 'inputVersion' as input_version, " +
  "embedding_metadata ->> 'dims' as dims, " +
  "count(*) as n from skill_candidates " +
  "where embedding is not null and embedding_metadata ->> 'provider' is not null " +
  "group by embedding_metadata ->> 'provider', embedding_metadata ->> 'model', " +
  "embedding_metadata ->> 'inputVersion', embedding_metadata ->> 'dims' order by n desc";

/**
 * (c) vectors the ANN guard can never return while the cosine guard still compares them.
 *
 * NOT a literal `embedding_metadata is null`: migration 20260611010000 declared the column
 * `jsonb not null default '{}'::jsonb`, so a literal null test reports 0 on every row and the hole
 * stays invisible. An empty/`{}` object is the real shape of "no space", and it is what the RPC's
 * `coalesce(... ->> 'provider', '')` turns into a non-matching empty string. `->> 'provider' is
 * null` is true for BOTH shapes — extracting a key from a null jsonb yields null — so one predicate
 * covers the literal null column and the `{}`/key-absent row. It also stays parenthesis-free, which
 * the read-only guard requires: it refuses any word immediately followed by `(` outside its function
 * allowlist, so `and (a or b)` is rejected outright.
 */
export const CANDIDATE_METADATA_LESS_SQL =
  "select count(*) as n from skill_candidates where embedding is not null " +
  "and embedding_metadata ->> 'provider' is null";

export const EMBEDDING_SPACE_QUERIES = Object.freeze([
  MIRROR_DISTRIBUTION_SQL,
  MIRROR_NULL_MODEL_SQL,
  CANDIDATE_DISTRIBUTION_SQL,
  CANDIDATE_METADATA_LESS_SQL
]);

function toCount(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** `count(*)` and jsonb `->>` both arrive as strings over the REST transport; normalize once. */
export function normalizeMirrorTuple(row) {
  return {
    model: row?.model ?? null,
    dims: row?.dims === null || row?.dims === undefined ? null : toCount(row.dims),
    n: toCount(row?.n)
  };
}

export function normalizeCandidateTuple(row) {
  return {
    provider: row?.provider ?? null,
    model: row?.model ?? null,
    inputVersion: row?.input_version ?? row?.inputVersion ?? null,
    dims: row?.dims === null || row?.dims === undefined ? null : toCount(row.dims),
    n: toCount(row?.n)
  };
}

function describeMirror(tuple) {
  return `(${tuple.model ?? "null"}, ${tuple.dims ?? "null"})`;
}

function describeCandidate(tuple) {
  return `(${tuple.provider ?? "null"}, ${tuple.model ?? "null"}, ${tuple.inputVersion ?? "null"}, ${tuple.dims ?? "null"})`;
}

/**
 * Pure verdict over the four live results.
 *
 * @param {object} input
 * @param {Array} input.mirrorRows            rows of MIRROR_DISTRIBUTION_SQL
 * @param {number} input.mirrorNullModels     n of MIRROR_NULL_MODEL_SQL
 * @param {Array} input.candidateRows         rows of CANDIDATE_DISTRIBUTION_SQL
 * @param {number} input.metadataLessVectors  n of CANDIDATE_METADATA_LESS_SQL
 * @param {object} [input.pin]                defaults to PINNED_SKILL_EMBEDDING_SPACE
 */
export function classifyEmbeddingSpace(input) {
  const pin = input.pin ?? PIN;
  const mirror = (input.mirrorRows ?? []).map(normalizeMirrorTuple);
  const candidates = (input.candidateRows ?? []).map(normalizeCandidateTuple);
  const mirrorNullModels = toCount(input.mirrorNullModels);
  const metadataLessVectors = toCount(input.metadataLessVectors);
  const violations = [];
  const caveats = [];

  if (mirrorNullModels > 0) {
    violations.push({
      table: "skills_embeddings",
      reason: `${mirrorNullModels} row(s) have a null embedding_model, so their space cannot be attested`
    });
  }
  if (mirror.length > 1) {
    violations.push({
      table: "skills_embeddings",
      reason: `${mirror.length} distinct (embedding_model, embedding_dimensions) tuples; the space must be one: ${mirror.map(describeMirror).join(" | ")}`
    });
  }
  for (const tuple of mirror) {
    if (tuple.model !== pin.model || tuple.dims !== pin.dims) {
      violations.push({
        table: "skills_embeddings",
        reason: `${tuple.n} row(s) in ${describeMirror(tuple)} differ from the pin (${pin.model}, ${pin.dims})`
      });
    }
  }
  if (mirror.length === 0) {
    caveats.push("skills_embeddings is empty — nothing attested for the federated mirror.");
  }

  if (candidates.length > 1) {
    violations.push({
      table: "skill_candidates",
      reason: `${candidates.length} distinct embedding_metadata tuples; the ranked space must be one: ${candidates.map(describeCandidate).join(" | ")}`
    });
  }
  for (const tuple of candidates) {
    if (
      tuple.provider !== pin.provider ||
      tuple.model !== pin.model ||
      tuple.inputVersion !== pin.inputVersion ||
      tuple.dims !== pin.dims
    ) {
      violations.push({
        table: "skill_candidates",
        reason: `${tuple.n} row(s) in ${describeCandidate(tuple)} differ from the pin ${describeCandidate(pin)}`
      });
    }
  }
  if (candidates.length === 0) {
    caveats.push("no skill_candidates row carries both a vector and embedding_metadata — nothing attested for the ranked space.");
  }

  if (metadataLessVectors > 0) {
    violations.push({
      table: "skill_candidates",
      reason: `${metadataLessVectors} row(s) have an embedding with no embedding_metadata: invisible to the ANN guard, yet compared on shape alone by guardedCosineSimilarity`
    });
  }

  // "Nothing attested" must never exit 0 — a green that proved nothing is the failure mode this
  // whole script exists to prevent.
  if (mirror.length === 0 && candidates.length === 0) {
    violations.push({
      table: "(both)",
      reason: "both distributions are empty; this run attested nothing. Check the scope/credentials before trusting a clean result"
    });
  }

  const mirrorRowCount = mirror.reduce((sum, tuple) => sum + tuple.n, 0) + mirrorNullModels;
  const candidateRowCount = candidates.reduce((sum, tuple) => sum + tuple.n, 0);
  return {
    violations,
    caveats,
    mirror,
    candidates,
    mirrorNullModels,
    metadataLessVectors,
    mirrorRowCount,
    candidateRowCount,
    pin
  };
}

export function renderReport(verdict) {
  const lines = [];
  lines.push(`PIN  ${describeCandidate(verdict.pin)}  (provider, model, inputVersion, dims)`);
  lines.push(`(a) skills_embeddings — ${verdict.mirrorRowCount} row(s), ${verdict.mirror.length} tuple(s), ${verdict.mirrorNullModels} null model(s)`);
  for (const tuple of verdict.mirror) lines.push(`      ${tuple.n.toString().padStart(6)}  ${describeMirror(tuple)}`);
  lines.push(`(b) skill_candidates (ranked space) — ${verdict.candidateRowCount} vector(s), ${verdict.candidates.length} tuple(s)`);
  for (const tuple of verdict.candidates) lines.push(`      ${tuple.n.toString().padStart(6)}  ${describeCandidate(tuple)}`);
  lines.push(`(c) embedding present, embedding_metadata absent — ${verdict.metadataLessVectors} row(s)`);
  return lines.join("\n");
}

const HELP = `check-embedding-space — live "one embedding space" attestation for skill vectors (read-only).

Usage:
  node --env-file=.env scripts/check-embedding-space.mjs
  node scripts/check-embedding-space.mjs --help

Reports, and fails on drift in, three things:
  (a) skills_embeddings   group by (embedding_model, embedding_dimensions) + null-model count
  (b) skill_candidates    group by the four embedding_metadata keys (the space skill-find ranks in)
  (c) the count of rows with an embedding and no embedding_metadata

Exit: 0 clean · 1 drift (>1 tuple, a tuple off the pin, a null model, a metadata-less vector, or
nothing attested) · 2 configuration error. Operator-run; never part of pnpm test.`;

async function runQuery(ref, token, sql) {
  assertReadOnlyDbQueryV1(sql);
  const response = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: sql, read_only: true })
  });
  const text = await response.text();
  if (response.status >= 300) {
    console.error(`query ${response.status}: ${text}`);
    process.exit(2);
  }
  return JSON.parse(text);
}

async function main() {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    console.log(HELP);
    process.exit(0);
  }

  const ref = process.env.SUPABASE_PROJECT_REF;
  const token = process.env.SUPABASE_ACCESS_TOKEN;
  if (!ref || !token) {
    // Same refusal shape as scripts/db-q.mjs: a detached fleet-lane worktree has no `.env`, so name
    // the env file to re-run with instead of a bare "missing".
    const hint = missingDbEnvHint(process.env.SERAI_HOST_ENV_FILE
      ? `Re-run as: node --env-file=${process.env.SERAI_HOST_ENV_FILE} scripts/check-embedding-space.mjs`
      : "Re-run as: node --env-file=<abs path to the main checkout .env> scripts/check-embedding-space.mjs (fleet lanes are never given an env file; they run read-only DB checks through `hub invoke-host-command`).");
    console.error(`missing SUPABASE_PROJECT_REF / SUPABASE_ACCESS_TOKEN. ${hint}`);
    process.exit(2);
  }

  // Sequential on purpose: four small reads, and a credential/permission failure should stop at the
  // first one rather than fan four rejected requests at the API.
  const mirrorRows = await runQuery(ref, token, MIRROR_DISTRIBUTION_SQL);
  const mirrorNull = await runQuery(ref, token, MIRROR_NULL_MODEL_SQL);
  const candidateRows = await runQuery(ref, token, CANDIDATE_DISTRIBUTION_SQL);
  const metadataLess = await runQuery(ref, token, CANDIDATE_METADATA_LESS_SQL);

  const verdict = classifyEmbeddingSpace({
    mirrorRows,
    mirrorNullModels: mirrorNull?.[0]?.n,
    candidateRows,
    metadataLessVectors: metadataLess?.[0]?.n
  });

  if (verdict.violations.length === 0) {
    console.log(`OK: one embedding space, equal to the pin.\n${renderReport(verdict)}`);
    for (const caveat of verdict.caveats) console.log(`CAVEAT: ${caveat}`);
    process.exit(0);
  }

  console.error(`DRIFT: ${verdict.violations.length} embedding-space violation(s).\n${renderReport(verdict)}`);
  for (const violation of verdict.violations) console.error(`  - ${violation.table}  -> ${violation.reason}`);
  for (const caveat of verdict.caveats) console.error(`CAVEAT: ${caveat}`);
  console.error(
    "\nFix: set SERAI_SKILL_FORGE_EMBEDDING_PROVIDER to the pinned space so new vectors are written in it, then re-embed the off-space rows through `hub skill-embed-backfill --space-unify` (plan first, it overwrites vectors). Never widen the pin to match drifted rows."
  );
  process.exit(1);
}

// Runs only as the entrypoint, never on import (offline test safe). Both sides are resolved through
// symlinks: a plain string comparison is false when the checkout is reached through a symlinked
// path, and the guard would then exit 0 without having checked anything.
function isEntrypoint() {
  if (!process.argv[1]) return false;
  const real = (path) => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  return real(process.argv[1]) === real(fileURLToPath(import.meta.url));
}

if (isEntrypoint()) {
  await main();
}
