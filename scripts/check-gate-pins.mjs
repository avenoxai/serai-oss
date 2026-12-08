#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./lib/script-entry.mjs";
import { CLI_RUNTIME_OWNERS } from "./verify-fast.mjs";
import { ACTIVE_PERF_GOAL_ID, ACTIVE_PERF_GOAL_PATH, readPerfGoal, verifyProtectedArtifacts } from "../packages/bench/src/system-eval/perf/goal.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha256Pattern = /^[a-f0-9]{64}$/u;

function ownedFile(root, path) {
  if (typeof path !== "string" || !path || isAbsolute(path) || path.split(/[\\/]/u).some(part => part === ".." || part.startsWith(".env"))) {
    throw new Error("pin path must be a repository file");
  }
  const absolute = realpathSync(resolve(root, path));
  const suffix = relative(realpathSync(root), absolute);
  if (isAbsolute(suffix) || suffix === ".." || suffix.startsWith("../") || suffix.startsWith("..\\")) {
    throw new Error("pin path escapes the repository");
  }
  if (suffix.split(/[\\/]/u).some(part => part.startsWith(".env"))) throw new Error("pin path must not read environment files");
  return absolute;
}

// Source-only identity checks: no build, runtime store, collector, stamp or re-pin.
export function checkGatePins({ root = repoRoot } = {}) {
  const failures = [];
  for (const [file, owner] of Object.entries(CLI_RUNTIME_OWNERS)) {
    const path = `apps/cli/${file}`;
    try {
      if (!sha256Pattern.test(owner.sha256)) throw new Error("invalid reviewed SHA-256");
      const actual = createHash("sha256").update(readFileSync(ownedFile(root, path))).digest("hex");
      if (actual !== owner.sha256) failures.push({ path, reason: `CLI ownership hash mismatch: expected ${owner.sha256}, got ${actual}` });
    } catch (error) {
      failures.push({ path, reason: error.message });
    }
  }

  const goalPath = `packages/bench/${ACTIVE_PERF_GOAL_PATH}`;
  let artifactCount = 0;
  try {
    const goal = readPerfGoal(ownedFile(root, goalPath));
    if (goal.goalId !== ACTIVE_PERF_GOAL_ID || goal.status !== "active") throw new Error("active perf goal identity mismatch");
    if (!goal.protectedArtifacts.length) throw new Error("active perf goal has no protected artifacts");
    const paths = new Set();
    // Validate the entire list before the verifier reads any artifact bytes.
    for (const artifact of goal.protectedArtifacts) {
      if (!artifact || !sha256Pattern.test(artifact.sha256)) throw new Error("invalid protected artifact SHA-256");
      if (paths.has(artifact.path)) throw new Error(`duplicate protected artifact: ${artifact.path}`);
      paths.add(artifact.path);
      ownedFile(root, artifact.path);
    }
    artifactCount = paths.size;
    failures.push(...verifyProtectedArtifacts(goal, root));
  } catch (error) {
    failures.push({ path: goalPath, reason: error.message });
  }
  return { ok: failures.length === 0, ownershipCount: Object.keys(CLI_RUNTIME_OWNERS).length, artifactCount, failures };
}

if (isMainModule(import.meta.url)) {
  const result = checkGatePins();
  for (const failure of result.failures) console.error(`${failure.path}: ${failure.reason}`);
  if (!result.ok) process.exitCode = 1;
  else console.log(`Gate pins current: ${result.ownershipCount} CLI owners, ${result.artifactCount} active perf artifacts.`);
}
