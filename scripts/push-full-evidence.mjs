import { spawnSync } from "./lib/portable-spawn.mjs";
import { fullRequirements, fullDeltaRequirements, fullPackageBuildRequirements, validateFullEvidence, validateFullDeltaEvidence, githubRepo } from "./full-evidence.mjs";

export function parsePushUpdates(input) {
  return input.trim().split("\n").filter(Boolean).map(line => {
    const parts = line.trim().split(/\s+/u);
    if (parts.length !== 4 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(parts[1]) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(parts[3])) throw new Error("Malformed pre-push ref update");
    const [localRef, localSha, remoteRef, remoteSha] = parts;
    return { localRef, localSha, remoteRef, remoteSha };
  });
}
// A bounded, read-only query. Failure falls back to the existing local plan.
export function pushFullDeferral({ root, env, push, treeState }) {
  if (!push?.updates?.length || !treeState.clean) return null;
  const deadline = Date.now() + 30_000;
  const invoke = (program, args) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("CI evidence timeout");
    const childEnv = { ...env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" };
    delete childEnv.GH_HOST; delete childEnv.GH_REPO;
    const result = spawnSync(program, program === "git" ? ["--no-replace-objects", ...args] : args, { cwd: root, env: childEnv, encoding: "utf8", timeout: Math.min(15_000, remaining), maxBuffer: 16 * 1024 * 1024 });
    if (result.error || result.status !== 0) throw new Error("CI evidence unavailable");
    return result.stdout.trim();
  };
  try {
    const remote = invoke("git", ["remote", "get-url", push.remoteName]);
    const pushRemote = invoke("git", ["remote", "get-url", "--push", "--all", push.remoteName]);
    if (remote !== pushRemote || remote !== push.remoteUrl) return null;
    const repo = githubRepo(remote);
    const gh = (...args) => JSON.parse(invoke("gh", [...args, "--repo", repo]));
    const updates = push.updates;
    if (updates.some(update => update.remoteRef !== "refs/heads/main" && !/^refs\/heads\/land(?:-delta)?\/.+/u.test(update.remoteRef))) return null;
    if (updates.some(update => !/^0+$/u.test(update.localSha) && update.localSha !== treeState.head)) return null;
    if (updates.some(update => update.remoteRef === "refs/heads/main" && /^0+$/u.test(update.localSha))) return null;
    for (const update of updates.filter(update => update.remoteRef === "refs/heads/main")) {
      const sha = update.localSha;
      const requirements = fullRequirements(invoke("git", ["show", `${sha}:.github/workflows/full.yml`]));
      const packageBuilds = fullPackageBuildRequirements(requirements);
      const runs = gh("run", "list", "--workflow", "full.yml", "--commit", sha, "--event", "push", "--limit", "100", "--json", "databaseId,headSha,headBranch,event,status,conclusion,workflowName");
      let verified = false;
      for (const run of runs) {
        if (run.headSha !== sha || run.workflowName !== "FULL" || run.event !== "push" || run.status !== "completed" || run.conclusion !== "success" || (run.headBranch !== "main" && !/^land\/.+/u.test(run.headBranch))) continue;
        const view = gh("run", "view", String(run.databaseId), "--json", "headSha,headBranch,event,workflowName,status,conclusion,jobs");
        if (validateFullEvidence(view, { sha, branch: run.headBranch, requirements }).ok) { verified = true; break; }
      }
      // A test-only repair can carry FULL delta evidence instead: its plan job verified the base's
      // FULL run in CI, and its quality and standalone legs are FULL's own.
      // A FULL run on this SHA that did not pass has judged it; delta evidence cannot override it.
      const fullJudged = runs.some(run => run.headSha === sha && run.workflowName === "FULL" && !(run.status === "completed" && run.conclusion === "success"));
      if (!verified && !fullJudged) {
        const deltaRuns = gh("run", "list", "--workflow", "full-delta.yml", "--commit", sha, "--event", "workflow_dispatch", "--limit", "100", "--json", "databaseId,headSha,headBranch,event,status,conclusion,workflowName");
        for (const run of deltaRuns) {
          if (run.headSha !== sha || run.workflowName !== "FULL delta" || run.event !== "workflow_dispatch" || run.status !== "completed" || run.conclusion !== "success" || !/^land-delta\/.+/u.test(run.headBranch ?? "")) continue;
          const view = gh("run", "view", String(run.databaseId), "--json", "headSha,headBranch,event,workflowName,status,conclusion,jobs");
          const deltaRequirements = fullDeltaRequirements(invoke("git", ["show", `${sha}:.github/workflows/full-delta.yml`]), view.jobs ?? []);
          if (validateFullDeltaEvidence(view, { sha, branch: run.headBranch, requirements, packageBuilds, deltaRequirements }).ok) { verified = true; break; }
        }
      }
      if (!verified) return null;
    }
    return updates.some(update => update.remoteRef === "refs/heads/main")
      ? { evidence: "validated", reason: "hook verified completed successful FULL for the exact SHA through gh; cheap local guardrails only" }
      : { evidence: "pending", reason: "land/** candidate push: CI runs FULL (or a dispatched FULL delta on land-delta/**) on this exact SHA; cheap local guardrails only" };
  } catch { return null; }
}
