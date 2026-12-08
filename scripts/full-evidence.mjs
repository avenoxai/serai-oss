// Shared, fail-closed evidence contract for the landing queue and pre-push hook.
import { createRequire } from "node:module";

const PACKAGE_BUILD_STEPS = new Set([
  "Build this package and its dependencies",
  "Build the CLI and MCP server for cross-process suites"
]);

function matrixText(text, matrix) {
  return String(text).replace(/\$\{\{\s*matrix\.(\w+)\s*\}\}/gu, (_, key) => {
    if (!Object.hasOwn(matrix, key)) throw new Error(`Unknown FULL matrix key: ${key}`);
    return matrix[key];
  });
}
function requiredStep(step, matrix) {
  if (step["continue-on-error"] !== undefined && step["continue-on-error"] !== false) throw new Error("FULL cannot contain continue-on-error steps");
  const condition = step.if?.replace(/^\$\{\{\s*|\s*\}\}$/gu, "").trim();
  if (!condition || ["always()", "!cancelled()", "success()"].includes(condition)) return true;
  // Only static matrix guards may make a step optional. Never interpret arbitrary expressions.
  const terms = condition.split(/\s*\|\|\s*/u).map(term => {
    const match = /^matrix\.(\w+) == '([^']*)'$/u.exec(term);
    if (!match || !Object.hasOwn(matrix, match[1])) throw new Error(`Unsupported FULL step condition: ${condition}`);
    return matrix[match[1]] === match[2];
  });
  return terms.some(Boolean);
}
export function fullRequirements(source) {
  const { parse } = createRequire(new URL("../packages/core/package.json", import.meta.url))("yaml");
  const workflow = parse(source);
  if (workflow?.name !== "FULL" || !workflow.jobs || !Object.keys(workflow.jobs).length) throw new Error("Missing FULL workflow jobs");
  const requirements = [];
  for (const [id, job] of Object.entries(workflow.jobs)) {
    if (job.uses || job["continue-on-error"] || (job.if && job.if !== "always()")) throw new Error(`Unsupported FULL job: ${id}`);
    const matrix = job.strategy?.matrix;
    if (matrix && (!Array.isArray(matrix.include) || !matrix.include.length || Object.keys(matrix).some(key => key !== "include"))) throw new Error(`Unsupported FULL matrix: ${id}`);
    if (!Array.isArray(job.steps) || !job.steps.length) throw new Error(`Missing FULL steps: ${id}`);
    for (const row of matrix?.include ?? [{}]) {
      const name = matrixText(job.name ?? id, row);
      if (name.includes("${{")) throw new Error(`Unsupported FULL job name: ${name}`);
      const steps = job.steps.map(step => {
        if (typeof step.name !== "string" || !step.name) throw new Error(`FULL steps need explicit names: ${id}`);
        return { name: matrixText(step.name, row), required: requiredStep(step, row) };
      });
      if (new Set(steps.map(step => step.name)).size !== steps.length) throw new Error(`Duplicate FULL step name: ${name}`);
      if (row.package !== undefined && !steps.some(step => PACKAGE_BUILD_STEPS.has(step.name) && step.required)) {
        throw new Error(`${name}: no required package build; check the matrix guards`);
      }
      requirements.push({ name, steps });
    }
  }
  if (new Set(requirements.map(job => job.name)).size !== requirements.length) throw new Error("Duplicate FULL job names");
  return requirements;
}

/** Expand the delta plan's dynamic package jobs using the exact candidate workflow's steps. */
export function fullDeltaRequirements(source, jobs) {
  const { parse } = createRequire(new URL("../packages/core/package.json", import.meta.url))("yaml");
  const workflow = parse(source);
  if (workflow?.name !== "FULL delta" || !workflow.jobs) throw new Error("Missing FULL delta workflow jobs");
  const packages = workflow.jobs.packages;
  if (packages?.name !== "${{ matrix.package }} delta ${{ matrix.part }}" || packages.needs !== "plan"
    || packages.strategy?.matrix?.include !== "${{ fromJSON(needs.plan.outputs.matrix) }}"
    || Object.keys(packages.strategy.matrix).some(key => key !== "include")) throw new Error("Unsupported FULL delta package matrix");
  const rows = jobs.filter(job => /^@serai\/[a-z-]+ delta /u.test(job.name)).map(job => {
    const match = /^(@serai\/[a-z-]+) delta ([1-9]\d*)\/([1-9]\d*)$/u.exec(job.name);
    if (!match || !Number.isSafeInteger(Number(match[2])) || !Number.isSafeInteger(Number(match[3]))
      || Number(match[2]) > Number(match[3])) throw new Error("Unsupported FULL delta package job name");
    return { package: match[1], part: `${match[2]}/${match[3]}` };
  });
  if (!rows.length) throw new Error("Missing FULL delta package jobs");
  const parts = new Map();
  for (const row of rows) {
    const [index, total] = row.part.split("/").map(Number);
    const packageParts = parts.get(row.package) ?? { total, seen: new Set() };
    if (packageParts.total !== total || packageParts.seen.has(index)) throw new Error(`${row.package}: inconsistent or duplicate FULL delta parts`);
    packageParts.seen.add(index);
    parts.set(row.package, packageParts);
  }
  for (const [name, packageParts] of parts) {
    if (packageParts.seen.size !== packageParts.total) throw new Error(`${name}: missing FULL delta parts`);
  }
  // This proves every 1..N part of each reported package. An entirely absent package
  // cannot be reconstructed from job names; the authenticated plan owns that inventory.
  // Only this known plan expression is dynamic. FULL's existing parser enforces the same
  // mandatory step names, static matrix guards and unsupported-expression refusal.
  packages.strategy.matrix.include = rows;
  workflow.name = "FULL";
  return fullRequirements(JSON.stringify(workflow));
}

/** Build requirements shared by all shards of a package, from the workflow being proved. */
export function fullPackageBuildRequirements(requirements) {
  const packages = new Map();
  for (const job of requirements) {
    const match = /^(@serai\/[a-z-]+) \d+\/\d+$/u.exec(job.name);
    if (!match) continue;
    const steps = job.steps.filter(step => PACKAGE_BUILD_STEPS.has(step.name));
    if (!steps.some(step => step.required)) throw new Error(`${job.name}: no required package build`);
    const previous = packages.get(match[1]);
    if (previous && JSON.stringify(previous) !== JSON.stringify(steps)) throw new Error(`${match[1]}: inconsistent shard build requirements`);
    packages.set(match[1], steps);
  }
  return packages;
}

/** An ineligible build may be skipped; the build supplying the test's closure must pass. */
export function packageBuildErrors(job, packageName, packageBuilds) {
  const expected = packageBuilds instanceof Map ? packageBuilds.get(packageName) : undefined;
  if (!expected?.some(step => step.required)) return [`${job.name}: no package build requirements for ${packageName}`];
  const actual = Array.isArray(job.steps) ? job.steps : [];
  return expected.flatMap(step => {
    const matches = actual.filter(found => found.name === step.name);
    return matches.length === 1 && matches[0].status === "completed" &&
      (step.required ? ["success"] : ["success", "skipped"]).includes(matches[0].conclusion)
      ? [] : [`${job.name}: ${step.name} did not pass`];
  });
}

export function validateFullEvidence(view, { sha, branch, requirements }) {
  const errors = [];
  if (view.headSha !== sha || (branch !== undefined && view.headBranch !== branch) || view.event !== "push" || view.workflowName !== "FULL") errors.push("FULL run identity mismatch");
  const jobs = Array.isArray(view.jobs) ? view.jobs : [];
  for (const expected of requirements) {
    const matches = jobs.filter(job => job.name === expected.name);
    if (matches.length !== 1) { errors.push(`${expected.name}: expected exactly one job, got ${matches.length}`); continue; }
    const job = matches[0];
    if (job.status !== "completed" || job.conclusion !== "success") errors.push(`${job.name} (${job.conclusion ?? job.status})`);
    const steps = Array.isArray(job.steps) ? job.steps : [];
    for (const step of expected.steps) {
      const matches = steps.filter(actual => actual.name === step.name);
      if (matches.length !== 1 || matches[0].status !== "completed" || !(step.required ? ["success"] : ["success", "skipped"]).includes(matches[0].conclusion)) errors.push(`${job.name}: ${step.name} did not pass`);
    }
    if (steps.some(step => step.status !== "completed" || !["success", "skipped"].includes(step.conclusion))) errors.push(`${job.name}: unsuccessful step`);
  }
  if (jobs.some(job => !requirements.some(expected => expected.name === job.name))) errors.push("Unexpected FULL jobs");
  if (view.status !== "completed" || view.conclusion !== "success") errors.push("FULL run is not completed successfully");
  return { ok: errors.length === 0, errors };
}
/**
 * FULL delta evidence for the exact SHA: every job of a completed successful "FULL delta" run
 * passed, the run has its plan, its final FULL ready check and at least one planned package leg,
 * its quality and standalone legs carry every required step of FULL's own legs, and each
 * package leg proves the same eligible dependency build as the candidate's FULL workflow.
 * Every job also proves all required steps of the candidate's FULL delta workflow.
 */
export function validateFullDeltaEvidence(view, { sha, branch, requirements, packageBuilds, deltaRequirements = [] }) {
  const errors = [];
  if (view.headSha !== sha || (branch !== undefined && view.headBranch !== branch) || view.event !== "workflow_dispatch" || view.workflowName !== "FULL delta") errors.push("FULL delta run identity mismatch");
  if (view.status !== "completed" || view.conclusion !== "success") errors.push("FULL delta run is not completed successfully");
  const jobs = Array.isArray(view.jobs) ? view.jobs : [];
  for (const job of jobs) {
    if (job.status !== "completed" || job.conclusion !== "success") errors.push(`${job.name} (${job.conclusion ?? job.status})`);
    const steps = Array.isArray(job.steps) ? job.steps : [];
    if (steps.some(step => step.status !== "completed" || !["success", "skipped"].includes(step.conclusion))) errors.push(`${job.name}: unsuccessful step`);
    const packageName = /^(@serai\/[a-z-]+) delta \d+\/\d+$/u.exec(job.name)?.[1];
    if (packageName) errors.push(...packageBuildErrors(job, packageName, packageBuilds));
  }
  for (const name of ["plan", "FULL ready"]) if (jobs.filter(job => job.name === name).length !== 1) errors.push(`${name}: expected exactly one job`);
  if (!jobs.some(job => /^@serai\/[a-z-]+ delta \d+\/\d+$/u.test(job.name))) errors.push("no planned package leg");
  if (jobs.some(job => !["plan", "quality", "standalone", "FULL ready"].includes(job.name) && !/^@serai\/[a-z-]+ delta \d+\/\d+$/u.test(job.name))) errors.push("Unexpected FULL delta jobs");
  if (!deltaRequirements.length) errors.push("FULL delta workflow requirements unavailable");
  for (const expected of [...deltaRequirements, ...requirements.filter(job => job.name === "quality" || job.name === "standalone")]) {
    const matches = jobs.filter(job => job.name === expected.name);
    if (matches.length !== 1) { errors.push(`${expected.name}: expected exactly one job, got ${matches.length}`); continue; }
    const steps = Array.isArray(matches[0].steps) ? matches[0].steps : [];
    for (const step of expected.steps) {
      const found = steps.filter(actual => actual.name === step.name);
      if (found.length !== 1 || found[0].status !== "completed" || !(step.required ? ["success"] : ["success", "skipped"]).includes(found[0].conclusion)) errors.push(`${expected.name}: ${step.name} did not pass`);
    }
  }
  if (jobs.some(job => !deltaRequirements.some(expected => expected.name === job.name))) errors.push("Unexpected FULL delta workflow jobs");
  return { ok: errors.length === 0, errors };
}
export function githubRepo(remote) {
  const scp = /^[^@/]+@([^:]+):(.+)$/u.exec(remote);
  if (scp) return `${scp[1]}/${scp[2].replace(/\.git$/u, "")}`;
  try {
    const url = new URL(remote);
    if (["https:", "http:", "ssh:"].includes(url.protocol)) return `${url.hostname}${url.pathname.replace(/\.git$/u, "")}`;
  } catch { /* Local fixture origin. */ }
  return remote;
}
