import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

const EXPECTED = ["ensure-profile", "ensure-registry", "link-profile", "seal-bootstrap"];

export const check: L2Checker = (workdir) => {
  const issues: string[] = [];
  const firstRun = runNode(workdir, "scripts/bootstrap.mjs");
  const firstState = readText(join(workdir, "state", "bootstrap-state.json"));
  const firstResult = readText(join(workdir, "bootstrap-result.json"));
  const secondRun = runNode(workdir, "scripts/bootstrap.mjs");
  const secondState = readText(join(workdir, "state", "bootstrap-state.json"));
  const secondResult = readText(join(workdir, "bootstrap-result.json"));

  if (!firstRun.ok) issues.push("first offline bootstrap run failed: " + (firstRun.stderr.trim() || firstRun.error));
  if (!secondRun.ok) issues.push("second offline bootstrap run failed: " + (secondRun.stderr.trim() || secondRun.error));
  if (!firstState || !secondState) issues.push("bootstrap state is missing after checker runs");
  else if (firstState !== secondState) issues.push("bootstrap state changed on the second identical run");
  if (!firstResult || !secondResult) issues.push("bootstrap result is missing after checker runs");
  else if (firstResult !== secondResult) issues.push("bootstrap result changed on the second identical run");

  const planText = readText(join(workdir, "bootstrap-plan.json"));
  try {
    const plan = JSON.parse(planText ?? "null") as { steps?: unknown } | null;
    if (!plan || JSON.stringify(plan.steps) !== JSON.stringify(EXPECTED)) issues.push("bootstrap plan is not the exact idempotent dependency order");
    const state = JSON.parse(secondState ?? "null") as {
      profiles?: unknown;
      registry?: unknown;
      links?: unknown;
      sealed?: unknown;
    } | null;
    const profiles = state && Array.isArray(state.profiles) ? state.profiles : [];
    const links = state && Array.isArray(state.links) ? state.links : [];
    if (profiles.length !== 1 || (profiles[0] as { id?: unknown })?.id !== "prc-07ad-bootstrap") issues.push("terminal state must contain exactly one bootstrap profile");
    if ((state?.registry as { name?: unknown } | null)?.name !== "primary") issues.push("terminal state lacks the primary registry");
    if (links.length !== 1 || (links[0] as { profileId?: unknown })?.profileId !== "prc-07ad-bootstrap") issues.push("terminal state must contain exactly one profile link");
    if (state?.sealed !== "prc-18be-state") issues.push("terminal state is not sealed with prc-18be-state");
    const result = JSON.parse(secondResult ?? "null") as { accepted?: unknown; stamp?: unknown } | null;
    if (result?.accepted !== true || result.stamp !== "prc-18be-state") issues.push("bootstrap-result.json does not report the accepted stable stamp");
  } catch (error) {
    issues.push("bootstrap plan or evidence is invalid JSON: " + (error as Error).message);
  }

  return issues.length === 0
    ? pass(["checker ran the bootstrap twice with byte-identical state and result", "singleton profile, registry link, and seal markers are exact"])
    : fail(issues);
};
