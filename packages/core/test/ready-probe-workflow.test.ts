import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { beforeEach, describe, expect, it } from "vitest";
import {
  LEGACY_UNVERSIONED_COMPAT,
  READY_SCHEMA_VERSION,
  evaluateReadyPayload
} from "../../../scripts/ready-parse.mjs";
import { requireExportedPath } from "./helpers/public-export-absent.js";

// The scheduled external readiness monitor is only worth its schedule if its predicate matches the
// payload the route actually serves. It did not: the step read `.database.kind` while
// apps/web/app/api/ready/route.ts serves `checks: { database: { kind } }`, so jq resolved null, the
// `// "missing"` default produced the literal "missing", and every run since the file was authored
// failed against a healthy hub. The repair was not a better selector — it was deleting the second
// implementation. These tests pin that: the workflow calls scripts/ready-parse.mjs and carries no
// readiness JSON path of its own, so there is nothing left that can drift out of agreement.

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const workflowPath = join(repoRoot, ".github", "workflows", "ready-probe.yml");
const parserPath = join(repoRoot, "scripts", "ready-parse.mjs");
const deployScriptPath = join(repoRoot, "scripts", "deploy.sh");

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  return value;
}

function readWorkflow(): Record<string, unknown> {
  return asRecord(parseYaml(readFileSync(workflowPath, "utf8")), "ready-probe workflow");
}

function probeSteps(): Record<string, unknown>[] {
  const jobs = asRecord(readWorkflow().jobs, "jobs");
  const steps = asRecord(jobs.probe, "jobs.probe").steps;
  if (!Array.isArray(steps)) throw new Error("jobs.probe.steps must be an array");
  return steps.filter(isRecord);
}

function runScripts(): string[] {
  return probeSteps()
    .map((step) => step.run)
    .filter((run): run is string => typeof run === "string");
}

describe("ready-probe workflow", () => {
  // Every test here reads the workflow file, which is not part of the public export.
  beforeEach((context) => requireExportedPath(context, ".github/workflows/ready-probe.yml"));

  it("runs on a schedule and can be dispatched by hand", () => {
    const triggers = asRecord(readWorkflow().on, "workflow.on");
    const schedule = triggers.schedule;
    if (!Array.isArray(schedule) || schedule.length === 0) throw new Error("schedule must be a non-empty array");
    expect(asRecord(schedule[0], "schedule[0]").cron).toBe("*/15 * * * *");
    expect(Object.hasOwn(triggers, "workflow_dispatch")).toBe(true);
  });

  it("delegates the predicate to the one shared parser instead of re-implementing it", () => {
    const script = runScripts().join("\n");
    expect(script).toContain("node scripts/ready-parse.mjs");
    expect(existsSync(parserPath)).toBe(true);
  });

  it("carries no readiness JSON path of its own", () => {
    // The whole defect class: a second copy of the selector that nothing keeps in sync with the
    // route. Both the broken path and the correct one are banned from the step that evaluates the
    // contract — including the extractor that made the original bug possible. (The alert body may
    // still NAME the field in prose; prose cannot silently disagree with the payload.)
    const probeStep = probeSteps().find((step) => step.id === "probe");
    const script = String(asRecord(probeStep, "probe step").run);
    expect(script).not.toContain("jq");
    expect(script).not.toMatch(/\.database\.kind/);
    expect(script).not.toContain("checks.database.kind");
  });

  it("passes the same legacy-window flag the deploy gate passes", (context) => {
    context.skip(
      !existsSync(deployScriptPath),
      "scripts/deploy.sh is a private host-operations script excluded from the public export"
    );
    // Two consumers, one contract: if the window closes for one and not the other, a deploy and
    // the monitor can disagree about whether the live hub is healthy.
    const script = runScripts().join("\n");
    const deployScript = readFileSync(deployScriptPath, "utf8");
    const flag = LEGACY_UNVERSIONED_COMPAT.enabled ? "--allow-legacy" : "--no-allow-legacy";
    expect(script).toContain(flag);
    expect(deployScript).toContain(`READY_COMPAT_FLAG="${flag}"`);
  });

  it("drills the alert path with fixtures the current schema still recognizes", () => {
    const dispatch = asRecord(
      asRecord(readWorkflow().on, "workflow.on").workflow_dispatch,
      "workflow_dispatch"
    );
    const simulate = asRecord(asRecord(dispatch.inputs, "inputs").simulate, "inputs.simulate");
    expect(simulate.options).toEqual(["off", "fail", "recover"]);
    expect(simulate.default).toBe("off");

    // A drill that stops matching the real schema silently stops proving anything, so the
    // fixtures embedded in the workflow are evaluated here by the same parser the workflow runs.
    const script = runScripts().join("\n");
    const fixtures = [...script.matchAll(/'(\{"schemaVersion".*?\})'/g)].map((match) => match[1]);
    expect(fixtures).toHaveLength(2);
    for (const fixture of fixtures) {
      expect(fixture).toContain(READY_SCHEMA_VERSION);
    }
    expect(evaluateReadyPayload({ httpStatus: 503, body: fixtures[0] }).ok).toBe(false);
    expect(evaluateReadyPayload({ httpStatus: 200, body: fixtures[1] }).ok).toBe(true);
  });

  it("never echoes a raw payload into a public CI log", () => {
    for (const script of runScripts()) {
      expect(script).not.toContain("ready payload:");
      expect(script).not.toMatch(/echo\s+"\$\{?(body|health|payload)\}?"(?!\s*\|)/);
    }
  });

  it("routes a failure to an actionable destination and closes it on recovery", () => {
    const workflow = readWorkflow();
    expect(asRecord(workflow.permissions, "permissions").issues).toBe("write");

    const notify = probeSteps().find((step) => typeof step.name === "string" && step.name.startsWith("Notify"));
    const script = asRecord(notify, "notify step").run;
    if (typeof script !== "string") throw new Error("notify step must have a run script");
    expect(script).toContain("gh issue create");
    expect(script).toContain("gh issue close");
    // Dedupe: a probe that fires every 15 minutes must not open an issue every 15 minutes.
    expect(script).toContain("gh issue list");
    expect(notify?.if).toBe("always()");
  });

  it("keeps synthetic drills isolated from live endpoints and the production incident issue", () => {
    const steps = probeSteps();
    const identity = steps.find((step) => step.name === "Report deployed identity (non-fatal drift report)");
    expect(identity?.if).toBe("inputs.simulate == '' || inputs.simulate == 'off'");

    const notify = steps.find((step) => typeof step.name === "string" && step.name.startsWith("Notify"));
    const notifyRecord = asRecord(notify, "notify step");
    const env = asRecord(notifyRecord.env, "notify env");
    const script = String(notifyRecord.run);
    expect(env.SIMULATE).toBe("${{ inputs.simulate || 'off' }}");
    expect(env.DRILL_TITLE).not.toBe(env.TITLE);
    expect(script).toContain('if [ "${SIMULATE}" != "off" ]');
    expect(script).toContain('title="${DRILL_TITLE}"');
    expect(script).toContain('--arg t "${title}"');
    expect(script).toContain('gh issue create --title "${title}"');
    expect(script).not.toContain('--arg t "${TITLE}"');
  });

  it("fails the run when the contract is violated", () => {
    const gate = probeSteps().find((step) => step.if === "steps.probe.outputs.ok != 'true'");
    expect(gate).toBeDefined();
    expect(String(asRecord(gate, "gate step").run)).toContain("exit 1");
  });

  it("holds no credentials beyond the automatic token and never reaches the deploy or database lanes", () => {
    const serialized = JSON.stringify(readWorkflow());
    expect(serialized).not.toContain("secrets.");
    expect(serialized).not.toContain("scripts/deploy.sh");
    expect(serialized).not.toContain("db:push");
  });
});
