import { homedir } from "node:os";
import { hostFlowlyPathOptions } from "../skill-roots.js";
import {
  applyOnboardPlan,
  assertOnboardSurface,
  defaultRepoRoot,
  planOnboard,
  summarizeOnboardPlan
} from "../onboard.js";

export interface OnboardCommandInput {
  flags: Record<string, unknown>;
}

export function handleOnboardCommand(input: OnboardCommandInput): unknown {
  const { flags } = input;
  const surface = assertOnboardSurface(String(flags.surface));
  const home = flags.homeDir ? String(flags.homeDir) : homedir();
  const repoRoot = flags.repoRoot ? String(flags.repoRoot) : defaultRepoRoot();
  const plan = planOnboard({
    surface,
    homeDir: home,
    ...hostFlowlyPathOptions(flags.homeDir),
    repoRoot,
    force: flags.force === true
  });
  const summary = summarizeOnboardPlan(plan);
  if (flags.apply !== true) {
    return { mode: "plan", ...summary };
  }
  const result = applyOnboardPlan(plan);
  return { mode: "apply", ...summary, applied: result };
}
