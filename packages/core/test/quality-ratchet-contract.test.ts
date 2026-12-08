import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { absentFromPublicExport, requireExportedPath } from "./helpers/public-export-absent.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
// Private docs (not part of the public export): tests that read them skip with a reason when absent.
const QUALITY_RATCHET_DOC = "docs/QUALITY_RATCHET.md";

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * `node <file>` executed by scripts/quality-fast.mjs, in a shape that tolerates extra arguments.
 * The point is that the file RUNS; pinning the exact spelling would go red on
 * `run("node", [file, "--json"])`, which preserves execution.
 */
function executesUnderFastGate(file: string): RegExp {
  return new RegExp(`run\\("node", \\[\\s*(?:"--import",\\s*"tsx",\\s*)?"${escapeRegExp(file)}"`, "u");
}

function scriptsOf(path: string): Record<string, string> {
  const scripts = readJson(path).scripts;
  if (!scripts || typeof scripts !== "object" || Array.isArray(scripts)) {
    throw new Error(`${path} has no scripts object`);
  }
  return scripts as Record<string, string>;
}

function runPackageManagerCheck(userAgent?: string) {
  const env = { ...process.env };
  // Windows env names are case-insensitive, and pnpm exposes this one upper-cased
  // (NPM_CONFIG_USER_AGENT). Drop every spelling first, or the child keeps the original value.
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "npm_config_user_agent") delete env[key];
  }
  if (userAgent !== undefined) {
    env.npm_config_user_agent = userAgent;
  }
  return spawnSync(process.execPath, [join(repoRoot, "scripts", "check-package-manager.mjs")], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
}

describe("quality ratchet contract", () => {
  it("runs source-only identity checks before host probes and costly fast-gate suites", () => {
    const fast = readFileSync(join(repoRoot, "scripts", "quality-fast.mjs"), "utf8");
    expect(fast).toMatch(executesUnderFastGate("scripts/check-gate-pins.mjs"));
    const pinCheck = fast.indexOf('run("node", ["--import", "tsx", "scripts/check-gate-pins.mjs"])');
    expect(pinCheck).toBeGreaterThan(-1);
    expect(pinCheck).toBeLessThan(fast.indexOf('runPnpm('));
    expect(pinCheck).toBeLessThan(fast.indexOf('runDiffCheck()'));
    expect(fast.slice(0, pinCheck)).not.toContain('run("node", ["scripts/run-standalone-tests.mjs"]');
    const referenceCheck = fast.indexOf('run("node", ["scripts/gen-cli-reference.mjs", "--check"])');
    expect(referenceCheck).toBeGreaterThan(pinCheck);
    expect(referenceCheck).toBeLessThan(fast.indexOf('runPnpm('));
  });

  it("documents the repo-native quality tiers and parallel-agent policy", (context) => {
    requireExportedPath(context, QUALITY_RATCHET_DOC);
    const doc = readFileSync(join(repoRoot, "docs", "QUALITY_RATCHET.md"), "utf8");

    expect(doc).toContain("Fast Gate");
    expect(doc).toContain("Full Gate");
    expect(doc).toContain("Domain Gates");
    expect(doc).toContain("Runtime Truth Gate");
    expect(doc).toContain("Live DB Gate");
    expect(doc).toContain("Benchmark And Usefulness Gate");
    expect(doc).toContain("The implementation agent may use parallel agents.");
    expect(doc).toContain("Live DB migration apply and deploy stay single-lane.");
  });

  describe("baseline re-pin policy", () => {
    // A baseline move is the only review moment a new egress site gets. 2026-09-22 (GPF-D
    // MAJOR-4): a re-pin described as "mechanical, no behaviour change" carried +10 next-json-error
    // and +11 web-api-egress from a DIFFERENT lane's commit and named no site, so nobody reviewed
    // them as part of either change. The ratchet can only compare totals, so the doc carries the rule.
    const doc = absentFromPublicExport(QUALITY_RATCHET_DOC) ? "" : readFileSync(join(repoRoot, "docs", "QUALITY_RATCHET.md"), "utf8");
    const policy = doc.slice(doc.indexOf("## Baseline Re-Pin Policy"), doc.indexOf("## Promotion Policy"));
    beforeEach((context) => requireExportedPath(context, QUALITY_RATCHET_DOC));

    it("sits in its own section ahead of the promotion policy", () => {
      expect(doc.indexOf("## Baseline Re-Pin Policy")).toBeGreaterThan(-1);
      expect(doc.indexOf("## Baseline Re-Pin Policy")).toBeLessThan(doc.indexOf("## Promotion Policy"));
    });

    it.each([
      ["per-bucket attribution", /name, per changed bucket, the commit that introduced the delta/u],
      ["a leak classification with a reason", /classify each delta as not-a-leak \(or as a removed site\) with a reason/u],
      ["cross-lane attribution", /attribute deltas that belong to another lane's change to that lane/u],
      ["an isolated cross-commit re-pin", /carry a re-pin that absorbs other commits' deltas alone/u]
    ])("requires %s", (_rule, pattern) => {
      expect(policy).toMatch(pattern);
    });

    // The attribution commands the policy names must exist and honour the flags it tells people
    // to pass, or the "lookup, not a judgement call" promise is a dead link.
    it.each([
      "scripts/check-egress-ratchet.mjs",
      "scripts/check-governed-mutation-routes.mjs",
      "scripts/surface-parity-inventory.mjs"
    ])("names %s as a working attribution command", (script) => {
      expect(policy).toContain(`node ${script} --json --no-check`);
      const source = readFileSync(join(repoRoot, script), "utf8");
      expect(source).toContain('hasArg("--json")');
      expect(source).toContain('hasArg("--no-check")');
    });

    it("covers every inventory the baseline file pins", () => {
      const baseline = readJson(join(repoRoot, "scripts", "quality-ratchet-baseline.json"));
      for (const inventory of Object.keys(baseline)) {
        expect(policy).toContain(`\`${inventory}\``);
      }
    });
  });

  it("exposes the root quality commands used by docs and CI", (context) => {
    const scripts = scriptsOf(join(repoRoot, "package.json"));

    expect(scripts["verify:fast"]).toBe("node scripts/verify-fast.mjs");
    expect(scripts["verify:full"]).toBe("node scripts/quality-full.mjs");
    // C-GATE-prepush-defer-full: verify:fast runs only its guardrail inventories on this path, because
    // verify:full (a strict superset) runs typecheck, build and test exactly once after it.
    expect(scripts["verify:prepush"]).toMatch(/^pnpm verify:fast --defer-full && pnpm verify:full\b/);
    expect(scripts["test:python"]).toContain(
      "python3 -m unittest apps/cli/test/hermes_host_capability_probe_test.py"
    );
    expect(scripts["test:python"]).toContain(
      "python3 -m pytest integrations/hermes/serai-hermes/tests/"
    );
    expect(scripts["test:e2e"]).toContain("pnpm --filter @serai/web test:e2e");
    expect(scripts["check-test-registration"]).toContain("check-test-registration.mjs");
    for (const gate of ["verify:full", "test:python", "test:e2e", "check-test-registration"]) {
      expect(scripts["verify:release"]).toContain(gate);
    }
    expect(scripts["verify:release"]).toContain("verify:db:live");
    expect(scripts["verify:runtime"]).toBe(
      "node scripts/check-package-manager.mjs && node scripts/runtime-truth.mjs"
    );
    expect(scripts["verify:db:live"]).toBe(
      "node scripts/check-package-manager.mjs && node --env-file-if-exists=.env scripts/db-quality-ratchet.mjs"
    );
    expect(scripts["verify:measure"]).toBe(
      "node scripts/check-package-manager.mjs && pnpm --filter @serai/bench measure:release"
    );
    expect(scripts["quality:governance"]).toContain("@serai/core");
    expect(scripts["quality:governance"]).toContain("@serai/web");
    expect(scripts["quality:governance"]).toContain("check-governed-mutation-routes.mjs");
    expect(scripts["quality:governance"]).toContain("test/tool-router.test.ts");
    expect(scripts["quality:governance"]).toContain("test/owner-api-governance-ratchet.test.ts");
    expect(scripts["quality:egress"]).toContain("secret-patterns.test.ts");
    expect(scripts["quality:egress"]).toContain("check-egress-ratchet.mjs");
    expect(scripts["quality:egress"]).toContain("test/secret-patterns.test.ts");
    expect(scripts["quality:surface"]).toContain("http-transport.test.ts");
    expect(scripts["quality:surface"]).toContain("surface-bootstrap-parity.test.ts");
    expect(scripts["quality:surface"]).toContain("surface-parity-inventory.mjs --check");
    expect(scripts["quality:surface"]).toContain("test/http-transport.test.ts");
    expect(scripts["quality:surface"]).toContain("test/surface-bootstrap-parity.test.ts");
    expect(scripts["quality:store-concurrency"]).toBe(
      "node scripts/check-package-manager.mjs && node scripts/quality-store-concurrency.mjs"
    );
    expect(scripts["quality:db"]).toContain("test/schema-contract.test.ts");
    // The standalone gate is DERIVED from scripts/test-registry.json, not hand-listed here.
    // A literal file list in this script is what let 8 registered suites run nowhere while this
    // contract — which pinned only 4 of them — still passed.
    //
    // Pin EXECUTION, not a mention: `node --check scripts/run-standalone-tests.mjs` parses the
    // runner and exits without running a suite, and a trailing `--list`, `|| true` or `;` runs the
    // selection and throws the verdict away. Every one of those contains the runner name verbatim,
    // so a bare `toContain` would call the gate wired while nothing ran.
    expect(scripts.test).toMatch(/(?:^|&&)\s*node scripts\/run-standalone-tests\.mjs\s*(?:&&|$)/u);
    expect(scripts.test).not.toMatch(/-{1,2}c(?:heck)?\s+\S*run-standalone-tests\.mjs/u);
    expect(scripts.test).not.toMatch(/run-standalone-tests\.mjs\s+--list/u);
    expect(scripts.test).not.toMatch(/node --test /u);
    expect(scripts.test).toMatch(/&& pnpm -r --workspace-concurrency=1 test$/u);

    const dbPush = scripts["db:push"] ?? "";
    const dbPushGuard = readFileSync(
      resolve(repoRoot, "scripts", "db-push-guarded.mjs"),
      "utf8"
    );
    expect(dbPush).toBe("node scripts/db-push-guarded.mjs");
    expect(dbPushGuard).toContain("SERAI_DB_PUSH_PLAN");
    expect(dbPushGuard).toContain('"--list", "--json"');
    expect(dbPushGuard).toMatch(
      /export const POSTFLIGHT_GUARDS = Object\.freeze\(\[\s*"scripts\/check-definer-acl\.mjs",\s*"scripts\/check-catalog-drift\.mjs",\s*"scripts\/check-sharing-kind-parity\.mjs",\s*"scripts\/check-migration-content-drift\.mjs"\s*\]\)/
    );
    expect(scripts["db:check:migration-drift"]).toContain(
      "scripts/check-migration-content-drift.mjs"
    );

    const dbRatchet = readFileSync(join(repoRoot, "scripts", "db-quality-ratchet.mjs"), "utf8");
    expect(dbRatchet).toContain("check-sharing-kind-parity.mjs");
    expect(dbRatchet.indexOf("check-migration-content-drift.mjs")).toBeGreaterThan(
      dbRatchet.indexOf("check-sharing-kind-parity.mjs")
    );
    for (const liveTest of [
      "test/store-behavioral-parity.test.ts",
      "test/live-store-backstop.test.ts",
      "test/dataset-query-rpc-parity.test.ts"
    ]) {
      expect(dbRatchet).toContain(liveTest);
    }
    expect(dbRatchet).toContain("SERAI_REQUIRE_DISPOSABLE_SUPABASE");
    expect(dbRatchet).toContain("skippedLiveCount");

    const behavioralParity = readFileSync(
      join(repoRoot, "packages", "core", "test", "store-behavioral-parity.test.ts"),
      "utf8"
    );
    expect(behavioralParity).not.toContain(
      'backends().filter((backend) => backend.name !== "SupabaseHubStore (live)")'
    );
    expect(behavioralParity).toContain("await liveStore.flush()");
    expect(behavioralParity).toContain('{ sections: ["skills", "skillUsage"] }');

    const fast = readFileSync(join(repoRoot, "scripts", "quality-fast.mjs"), "utf8");
    expect(fast).toContain("check-test-registration.mjs");
    const syntaxRunner = readFileSync(join(repoRoot, "scripts", "check-javascript-syntax.mjs"), "utf8");
    expect(fast).toContain("check-javascript-syntax.mjs");
    expect(syntaxRunner).toContain("check-migration-content-drift.mjs");

    const full = readFileSync(join(repoRoot, "scripts", "quality-full.mjs"), "utf8");
    expect(full).toContain('["test:python", "test:e2e"]');
    expect(full).toContain("Optional prerequisite gates:");
    // Build must lead test: apps/cli's bundle-parity and hook-latency suites are build-gated and
    // skip themselves when dist is absent, so a test-then-build order left them dark in CI.
    expect(full.indexOf('["build", ["build"]]')).toBeGreaterThan(-1);
    expect(full.indexOf('["test", ["test"]]')).toBeGreaterThan(full.indexOf('["build", ["build"]]'));

    const testRegistry = readJson(join(repoRoot, "scripts", "test-registry.json"));
    expect(JSON.stringify(testRegistry.notes)).toContain("R35 W2B release-claim containment");

    // Membership of the standalone gate now lives in the registry, so pin it there instead.
    // db-push-exact is the load-bearing one: it guards the operator's only migration-apply lane
    // and was registered `standalone` while no runner named it.
    const registryEntries = testRegistry.entries as Record<string, string>;
    for (const standaloneFile of [
      "scripts/check-catalog-drift.test.mjs",
      "scripts/check-migration-content-drift.test.mjs",
      "scripts/check-test-registration.test.mjs",
      "scripts/reports-index.test.mjs",
      "scripts/db-push-exact.test.mjs",
      "scripts/db-push-guarded.test.mjs",
      "scripts/run-standalone-tests.test.mjs"
    ]) {
      expect(registryEntries[standaloneFile]).toBe("standalone");
    }

    // The batched syntax checker parses files without executing them, so a `fast` entry is covered
    // only when that runner ALSO runs the file. The registration checker enforces this
    // mechanically (scripts/check-test-registration.mjs runnerNamesFile); pin both halves here so
    // the relationship stays legible: the checker is both checked and RUN, and every fast-gate
    // script entry has a real invocation.
    expect(fast).toContain(
      'run("node", ["--no-warnings", "--experimental-vm-modules", "scripts/check-javascript-syntax.mjs"]);'
    );
    expect(syntaxRunner).toContain('"scripts/check-test-registration.mjs"');
    expect(fast).toMatch(executesUnderFastGate("scripts/check-test-registration.mjs"));
    for (const [file, gate] of Object.entries(registryEntries)) {
      if (gate !== "fast" || !file.startsWith("scripts/")) continue;
      expect(fast).toMatch(executesUnderFastGate(file));
    }
    // The standalone runner's execution proof is the root `test` script pinned above, not this
    // gate — which is why that pin has to be execution-shaped. The fast gate syntax-checks it.
    expect(syntaxRunner).toContain('"scripts/run-standalone-tests.mjs"');

    // The operator docs are private; everything above runs in every tree.
    requireExportedPath(context, "docs/DB_PLAN.md", "docs/DEPLOY.md");
    const dbPlan = readFileSync(join(repoRoot, "docs", "DB_PLAN.md"), "utf8");
    const deploy = readFileSync(join(repoRoot, "docs", "DEPLOY.md"), "utf8");
    expect(dbPlan).toContain("Exact-plan handoff is revalidated at apply.");
    expect(dbPlan).toContain("db:push:exact --list --json");
    expect(deploy).toContain("Immediately before the mutation, the guard re-runs the exact queue");
    expect(deploy).toMatch(/malformed, forged,\s+stale, or content-changed handoff/u);
  });

  it("fails verification entrypoints under an unpinned pnpm runtime", () => {
    const packageJson = readJson(join(repoRoot, "package.json"));

    expect(packageJson.packageManager).toBe("pnpm@9.15.1");
    expect(runPackageManagerCheck("pnpm/9.15.1 npm/? node/?").status).toBe(0);

    const wrongVersion = runPackageManagerCheck("pnpm/11.7.0 npm/? node/?");
    expect(wrongVersion.status).toBe(1);
    expect(wrongVersion.stderr).toContain("pnpm@9.15.1");
    expect(wrongVersion.stderr).toContain("pnpm/11.7.0");

    const missingPnpm = runPackageManagerCheck();
    expect(missingPnpm.status).toBe(1);
    expect(missingPnpm.stderr).toContain("no pnpm user agent");
  });

  it("guards package-manager-sensitive root scripts before running pnpm recursively", () => {
    const scripts = scriptsOf(join(repoRoot, "package.json"));
    const guard = "node scripts/check-package-manager.mjs && ";

    for (const scriptName of [
      "build",
      "typecheck",
      "lint",
      "test",
      "test:watch",
      "test:python",
      "test:e2e",
      "check-test-registration",
      "verify:runtime",
      "verify:db:live",
      "verify:release",
      "verify:measure",
      "quality:governance",
      "quality:egress",
      "quality:surface",
      "quality:store-concurrency",
      "quality:db"
    ]) {
      expect(scripts[scriptName]).toMatch(new RegExp(`^${guard.replaceAll(".", "\\.")}`));
    }
  });

  it("keeps steering measurements separate from release evidence", () => {
    const scripts = scriptsOf(join(repoRoot, "packages", "bench", "package.json"));

    expect(scripts["measure:all"]).toBe("tsx src/system-eval/measure-all.ts --steering");
    expect(scripts["measure:release"]).toBe("tsx src/system-eval/measure-all.ts --release");
  });

  it("documents measure:all --live as the explicit L2 launcher and source-report assembly path", (context) => {
    requireExportedPath(context, "docs/MEASURE_STEP.md");
    const doc = readFileSync(join(repoRoot, "docs", "MEASURE_STEP.md"), "utf8");

    expect(doc).toContain("measure:all --live");
    expect(doc).toContain("--live-report-path");
    expect(doc).toContain("bench-l2 run --live");
    for (const flag of ["--l2", "--web-budget", "--frontend", "--cold-start", "--hook-latency", "--bench-latency"]) {
      expect(doc).toContain(flag);
    }
  });

  it("keeps live DB and deploy mutation out of deterministic fast/full scripts", () => {
    const fast = readFileSync(join(repoRoot, "scripts", "quality-fast.mjs"), "utf8");
    const full = readFileSync(join(repoRoot, "scripts", "quality-full.mjs"), "utf8");

    for (const source of [fast, full]) {
      expect(source).not.toContain("db:push");
      expect(source).not.toContain("verify:db:live");
      expect(source).not.toContain("deploy.sh");
      expect(source).not.toContain("SUPABASE_SERVICE_ROLE_KEY");
    }
  });

  it("pins inventory baseline files and scripts for governance, egress, and surface drift", () => {
    const baseline = readJson(join(repoRoot, "scripts", "quality-ratchet-baseline.json"));
    expect(baseline).toHaveProperty("governance");
    expect(baseline).toHaveProperty("egress");
    expect(baseline).toHaveProperty("surface");

    const fast = readFileSync(join(repoRoot, "scripts", "quality-fast.mjs"), "utf8");
    expect(fast).toContain("check-governed-mutation-routes.mjs");
    expect(fast).toContain("check-egress-ratchet.mjs");
    expect(fast).toContain("surface-parity-inventory.mjs");
  });

  it("rejects an egress baseline that no longer exactly matches the measured inventory", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-egress-ratchet-"));
    try {
      const baseline = readJson(join(repoRoot, "scripts", "quality-ratchet-baseline.json")) as {
        egress: { total: number };
      };
      baseline.egress.total -= 1;
      const mutatedBaseline = join(tempDir, "quality-ratchet-baseline.json");
      writeFileSync(mutatedBaseline, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");

      const run = spawnSync(process.execPath, [join(repoRoot, "scripts", "check-egress-ratchet.mjs")], {
        cwd: repoRoot,
        env: {
          ...process.env,
          SERAI_QUALITY_BASELINE_PATH: mutatedBaseline
        },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
      });

      expect(run.status).toBe(1);
      expect(run.stderr).toContain("egress inventory drifted.");
      expect(run.stderr).toContain(`"total": ${baseline.egress.total}`);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects a governance baseline that no longer exactly matches the measured inventory", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-governance-ratchet-"));
    try {
      const baseline = readJson(join(repoRoot, "scripts", "quality-ratchet-baseline.json")) as {
        governance: {
          total: number;
          byClassification: Record<string, number>;
        };
      };
      baseline.governance.byClassification["cli-dispatch-direct-mutator"]! += 1;
      const mutatedBaseline = join(tempDir, "quality-ratchet-baseline.json");
      writeFileSync(mutatedBaseline, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");

      const run = spawnSync(process.execPath, [join(repoRoot, "scripts", "check-governed-mutation-routes.mjs")], {
        cwd: repoRoot,
        env: {
          ...process.env,
          SERAI_QUALITY_BASELINE_PATH: mutatedBaseline
        },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
      });

      expect(run.status).toBe(1);
      expect(run.stderr).toContain("governance inventory drifted.");
      // The mutated baseline is what the checker prints as "Expected"; derive it instead of pinning a count that rots.
      expect(run.stderr).toContain(`"cli-dispatch-direct-mutator": ${baseline.governance.byClassification["cli-dispatch-direct-mutator"]}`);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps shared Skill Forge persistence and the benchmark receipt in their owned governance buckets", () => {
    const run = spawnSync(
      process.execPath,
      [join(repoRoot, "scripts", "check-governed-mutation-routes.mjs"), "--json", "--no-check"],
      {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    expect(run.status).toBe(0);

    const inventory = JSON.parse(run.stdout) as {
      items: Array<{
        file: string;
        classification: string;
        method: string;
        text: string;
      }>;
    };
    const skillForgeItems = inventory.items.filter((item) =>
      item.method === "appendSkillForgeObservation" || item.method === "appendSkillForgeCluster"
    );
    expect(skillForgeItems.filter((item) => item.file === "apps/cli/src/index.ts")).toEqual([]);
    expect(skillForgeItems.filter((item) => item.file === "apps/cli/src/harness-hook-core.ts")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          classification: "cli-harness-receipt-primitive",
          method: "appendSkillForgeObservation"
        }),
        expect.objectContaining({
          classification: "cli-harness-receipt-primitive",
          method: "appendSkillForgeCluster"
        })
      ])
    );
    expect(inventory.items).toContainEqual(
      expect.objectContaining({
        file: "apps/cli/src/handlers/bench.ts",
        classification: "cli-handler-direct-mutator",
        method: "appendReceipt",
        text: "const receipt = runtimeStore.appendReceipt(createReceipt({"
      })
    );
    expect(inventory.items).toContainEqual(
      expect.objectContaining({
        file: "apps/cli/src/harness-context-delivery.ts",
        classification: "cli-benchmark-trace-primitive",
        method: "appendBenchTraces"
      })
    );
  });

  it("keeps store concurrency tied to deterministic local race and recovery suites", () => {
    const storeConcurrency = readFileSync(join(repoRoot, "scripts", "quality-store-concurrency.mjs"), "utf8");

    for (const testFile of [
      "jsonl-composite-race.test.ts",
      "store-behavioral-parity.test.ts",
      "receipt-chain-parity.test.ts",
      "run-events.test.ts",
      "triggers.test.ts",
      "delegation.test.ts",
      "tool-router-outbox.test.ts",
      "tool-router-outbox-wiring.test.ts",
      "mirror.test.ts",
      "mirror-outbox-append-io.test.ts",
      "scratchpad.test.ts",
      "workflow-task-claim-guards.test.ts",
      "workflow-runs.test.ts"
    ]) {
      expect(storeConcurrency).toContain(testFile);
    }
  });
});
