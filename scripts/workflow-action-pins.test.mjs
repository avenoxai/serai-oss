import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Supply-chain gate (night-1002 B-RDM-ci-pin, RDM1001-21): a tag or branch ref is mutable, so a
// workflow that names one runs whatever third-party code the ref points at today with the job's
// token. Every non-local action must therefore be pinned to a full 40-hex commit SHA.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflowsDir = join(repoRoot, ".github", "workflows");

export function workflowUses(yaml) {
  return yaml
    .split("\n")
    .map((line, index) => {
      const match = /^\s*(?:-\s*)?uses:\s*["']?([^\s"'#]+)["']?/.exec(line);
      return match ? { line: index + 1, value: match[1] } : null;
    })
    .filter((entry) => entry !== null);
}

export function isExternalAction(value) {
  return !value.startsWith("./") && !value.startsWith("docker://");
}

export function hasCommitPin(value) {
  return /^[^/@\s]+\/[^@\s]+@[0-9a-fA-F]{40}$/.test(value);
}

test("workflow uses parser handles step syntax and quoted values", () => {
  assert.deepEqual(workflowUses('  - uses: "owner/action@ref" # comment\n    uses: ./local/action\n'), [
    { line: 1, value: "owner/action@ref" },
    { line: 2, value: "./local/action" }
  ]);
});

test("local actions and docker images are exempt from the pin rule", () => {
  assert.equal(isExternalAction("./.github/actions/setup"), false);
  assert.equal(isExternalAction("docker://alpine:3.20"), false);
  assert.equal(isExternalAction("actions/checkout@v4"), true);
});

test("external actions require an exact commit SHA", () => {
  assert.equal(hasCommitPin("actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5"), true);
  assert.equal(hasCommitPin("github/codeql-action/upload-sarif@0123456789abcdef0123456789abcdef01234567"), true);
  assert.equal(hasCommitPin("actions/checkout@v4"), false);
  assert.equal(hasCommitPin("actions/checkout@main"), false);
  assert.equal(hasCommitPin("actions/checkout@0123456"), false);
});

test("every external action in every workflow is pinned to a commit SHA", () => {
  const offenders = [];
  const workflowFiles = readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name)).sort();
  assert.ok(workflowFiles.length > 0, `no workflow files found under ${workflowsDir}`);

  for (const filename of workflowFiles) {
    const yaml = readFileSync(join(workflowsDir, filename), "utf8");
    for (const usage of workflowUses(yaml)) {
      if (isExternalAction(usage.value) && !hasCommitPin(usage.value)) {
        offenders.push(`${filename}:${usage.line}: ${usage.value}`);
      }
    }
  }

  assert.deepEqual(offenders, [], `workflow actions must use 40-hex commit pins:\n${offenders.join("\n")}`);
});

/** The text of one top-level job in a workflow, from its key to the next job key. */
function workflowJob(yaml, jobName) {
  const lines = yaml.split("\n");
  const start = lines.indexOf(`  ${jobName}:`);
  if (start < 0) return undefined;
  const next = lines.findIndex((line, index) => index > start && /^  [A-Za-z0-9_-]+:\s*$/.test(line));
  return lines.slice(start, next < 0 ? lines.length : next).join("\n");
}

test("workflow job slicing stops at the next job key", () => {
  const yaml = ["jobs:", "  fast:", "    steps:", "      - run: a", "  full:", "    steps:", "      - run: b", "  last:", "    steps:", "      - run: c"].join("\n");
  assert.equal(workflowJob(yaml, "full"), ["  full:", "    steps:", "      - run: b"].join("\n"));
  assert.equal(workflowJob(yaml, "last"), ["  last:", "    steps:", "      - run: c"].join("\n"));
  assert.equal(workflowJob(yaml, "absent"), undefined);
});

test("the full CI job checks that the hook bundle was built and parses, after the build-bearing gate", () => {
  const workflow = readFileSync(join(workflowsDir, "ci.yml"), "utf8");
  const fullJob = workflowJob(workflow, "full");
  assert.ok(fullJob, "ci.yml must keep a job named full");

  // Both steps must be in the SAME job: dist/ does not travel between jobs, so the check is only
  // meaningful in the job that ran the build.
  const build = fullJob.indexOf("run: pnpm verify:full");
  const check = fullJob.indexOf("run: node --check apps/cli/dist/hub-hook.bundle.mjs");
  assert.ok(build >= 0, "the full job must retain its build-bearing verify:full gate");
  assert.ok(check >= 0, "the full job must check apps/cli/dist/hub-hook.bundle.mjs with node --check");
  assert.ok(check > build, "the hook bundle check must run after verify:full has built the bundle");
});
