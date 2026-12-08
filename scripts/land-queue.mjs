#!/usr/bin/env node
// Operator-invoked landing automation. No local FULL gate and no hook bypasses.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { fullRequirements, validateFullEvidence, githubRepo } from "./full-evidence.mjs";
import { discoverWorkspaces } from "./check-test-registration.mjs";
import { isMainModule } from "./lib/script-entry.mjs";

const exec = promisify(execFile);
export const EXIT = Object.freeze({ error: 1, conflict: 2, ciRed: 3, timeout: 4, mainMoved: 5 });
class QueueError extends Error {
  constructor(message, code = EXIT.error) { super(message); this.code = code; }
}
const help = `Usage: pnpm land:queue [branch|base..tip] [options]
Dry-run is the default: only inspect local git state; no fetch, worktree, push or gh call.
  --apply                  Fetch, rebase an isolated train, push, wait and land
  --name <name>            Candidate name (default: train)
  --timeout <seconds>      FULL wait budget per candidate (default: 7200)
  --poll <seconds>         CI poll interval (default: 15)
  --attempts <count>       Maximum candidates when main moves (default: 3)
  --close <n,...>           Comment and close PRs AFTER confirmed landing
  --comment-file <file>    Required with --close; reviewed comment body
  --help                   Show this help
Exit codes: 1 error, 2 rebase conflict, 3 CI red, 4 CI timeout, 5 main moved too often.
Failed/unlanded candidate branches are retained for diagnosis.`;

function options(args) {
  const o = { train: "HEAD", name: "train", timeout: 7200, poll: 15, attempts: 3, apply: false, close: [] };
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help") return { help: true };
    if (arg === "--apply") { o.apply = true; continue; }
    if (!arg.startsWith("-")) {
      if (positional) throw new QueueError("Only one branch or commit range is accepted.");
      o.train = arg; positional = true; continue;
    }
    const key = { "--name": "name", "--timeout": "timeout", "--poll": "poll", "--attempts": "attempts", "--close": "close", "--comment-file": "commentFile" }[arg];
    if (!key || args[i + 1] === undefined || args[i + 1].startsWith("--")) throw new QueueError(`Invalid option: ${arg}`);
    o[key] = args[++i];
  }
  for (const key of ["timeout", "poll", "attempts"]) {
    o[key] = Number(o[key]);
    if (!Number.isSafeInteger(o[key]) || o[key] <= 0) throw new QueueError(`--${key} must be a positive integer.`);
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(o.name)) throw new QueueError("--name must contain 1–64 letters, digits, underscores or hyphens.");
  if (typeof o.close === "string") {
    if (!/^[1-9][0-9]*(,[1-9][0-9]*)*$/.test(o.close)) throw new QueueError("--close expects comma-separated positive PR numbers.");
    o.close = [...new Set(o.close.split(","))];
  }
  if (Boolean(o.close.length) !== Boolean(o.commentFile)) throw new QueueError("Use --close and --comment-file together.");
  return o;
}

// Never include child environments or raw Git transport/auth errors in diagnostics.
async function command(program, args, cwd, timeout = 60_000) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" };
  if (program === "gh") { delete env.GH_REPO; delete env.GH_HOST; }
  try {
    const { stdout } = await exec(program, args, { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024 });
    return stdout.trim();
  } catch (cause) {
    const error = new QueueError(`${program} ${args[0]} failed${cause.killed ? " (command timeout)" : ""}.`);
    error.timedOut = cause.killed === true;
    throw error;
  }
}
const git = (cwd, ...args) => command("git", args, cwd, args[0] === "push" ? 360_000 : 60_000);
async function ancestor(cwd, base, tip) {
  try { await git(cwd, "merge-base", "--is-ancestor", base, tip); return true; } catch { return false; }
}
async function resolveCommit(cwd, ref) {
  return git(cwd, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
}
async function fetchMain(cwd) {
  await git(cwd, "fetch", "--no-tags", "origin", "refs/heads/main:refs/remotes/origin/main");
  return resolveCommit(cwd, "origin/main");
}
async function waitFull(cwd, repo, branch, sha, o, report) {
  const requirements = fullRequirements(await git(cwd, "show", `${sha}:.github/workflows/full.yml`));
  const deadline = Date.now() + o.timeout * 1000;
  const gh = async (...args) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new QueueError(`FULL timeout for ${sha}; retained ${branch}.`, EXIT.timeout);
    try { return await command("gh", [...args, "--repo", repo], cwd, Math.min(60_000, remaining)); }
    catch (error) {
      if (error.timedOut && Date.now() >= deadline) throw new QueueError(`FULL timeout for ${sha}; retained ${branch}.`, EXIT.timeout);
      throw error;
    }
  };
  while (Date.now() < deadline) {
    const runs = JSON.parse(await gh("run", "list", "--workflow", "full.yml", "--branch", branch, "--commit", sha, "--event", "push", "--limit", "20", "--json", "databaseId,headSha,headBranch,event,status,conclusion,workflowName"));
    const run = runs.find(r => r.headSha === sha && r.headBranch === branch && r.event === "push" && r.workflowName === "FULL");
    if (run) {
      const view = JSON.parse(await gh("run", "view", String(run.databaseId), "--json", "headSha,headBranch,event,workflowName,status,conclusion,jobs,url"));
      if (view.headSha !== sha || view.headBranch !== branch || view.event !== "push" || view.workflowName !== "FULL") throw new QueueError("FULL run identity changed; refusing to land.");
      if (view.status === "completed") {
        const jobs = view.jobs ?? [];
        const verdict = validateFullEvidence(view, { sha, branch, requirements });
        if (verdict.ok) {
          report(`FULL green: ${sha} (${view.url ?? run.databaseId}).`);
          return;
        }
        const failed = jobs.filter(job => job.conclusion !== "success" || job.steps?.some(step => step.conclusion === "failure"));
        report(`FULL red: ${sha}; failing jobs: ${verdict.errors.join(", ")}.`);
        let logDirectory;
        let logIndex = 0;
        for (const job of failed) {
          try {
            const log = await gh("run", "view", String(run.databaseId), "--job", String(job.databaseId), "--log-failed");
            try {
              if (!logDirectory) {
                const commonGitDirectory = resolve(cwd, await git(cwd, "rev-parse", "--git-common-dir"));
                logDirectory = await mkdtemp(join(commonGitDirectory, "serai-full-failure-"));
              }
              const logPath = join(logDirectory, `job-${String(logIndex++).padStart(3, "0")}.log`);
              await writeFile(logPath, log, { mode: 0o600 });
              report(`Full failed-step log: ${logPath}`);
            } catch {
              report(`Could not persist the full failed-step log for ${job.name}; showing the tail below.`);
            }
            report(`Log tail — ${job.name}:\n${log.split("\n").slice(-80).join("\n") || "No failed-step logs available."}`);
          } catch { report(`Logs unavailable for ${job.name}.`); }
        }
        throw new QueueError(`CI red; retained ${branch}.`, EXIT.ciRed);
      }
    }
    await sleep(Math.min(o.poll * 1000, Math.max(0, deadline - Date.now())));
  }
  throw new QueueError(`FULL timeout for ${sha}; retained ${branch}.`, EXIT.timeout);
}

export async function linkLandingDependencies(root, worktree) {
  const hasDirectory = async path => { try { return (await stat(path)).isDirectory(); } catch (error) { if (error.code === "ENOENT") return false; throw error; } };
  if (!(await hasDirectory(join(root, "node_modules")))) return;
  const lock = await readFile(join(root, "pnpm-lock.yaml"), "utf8");
  if (lock !== await readFile(join(worktree, "pnpm-lock.yaml"), "utf8")) throw new QueueError("Candidate lockfile differs from the installed checkout; install matching dependencies before landing.");
  // Cheap guardrails need source-mode CLI/tsx and YAML even in a fresh detached worktree.
  // Reuse only installed dependencies with the same lockfile; never install or build here.
  for (const directory of [".", ...discoverWorkspaces({ root })]) {
    const source = join(root, directory, "node_modules");
    const target = join(worktree, directory, "node_modules");
    if (await hasDirectory(source) && await hasDirectory(join(worktree, directory)) && !(await hasDirectory(target))) {
      // A node_modules symlink is NOT ignored by the usual node_modules/ rule.
      await mkdir(target);
      for (const entry of await readdir(source)) await symlink(join(source, entry), join(target, entry));
    }
  }
}

async function assertNonemptyTrain(cwd, base, tip) {
  const commits = (await git(cwd, "rev-list", `${base}..${tip}`)).split("\n").filter(Boolean);
  if (!commits.length) throw new QueueError("Train contains no commits after replay.");
  for (const commit of commits) {
    const tree = await git(cwd, "rev-parse", `${commit}^{tree}`);
    const parentTree = await git(cwd, "rev-parse", `${commit}^1^{tree}`);
    if (tree === parentTree) throw new QueueError(`Refusing empty train commit ${commit}; no candidate was pushed.`);
  }
}

export async function landQueue(args, { cwd = process.cwd(), report = console.log } = {}) {
  const o = options(args);
  if (o.help) { report(help); return; }
  const root = await git(cwd, "rev-parse", "--show-toplevel");
  const range = o.train.split("..");
  if (range.length > 2 || range.some(ref => !ref || ref.startsWith("."))) throw new QueueError("Use a branch/commit or an explicit base..tip range (not three-dot).");
  if (o.apply && await git(root, "status", "--porcelain")) throw new QueueError("Checkout must be clean before applying an already-reviewed train.");
  let main;
  let repo;
  if (o.apply) {
    const remote = await git(root, "remote", "get-url", "origin");
    const pushRemote = await git(root, "remote", "get-url", "--push", "--all", "origin");
    if (remote !== pushRemote) throw new QueueError("origin must have one matching fetch/push URL.");
    repo = githubRepo(remote);
    main = await fetchMain(root);
  }
  let tip = await resolveCommit(root, range.at(-1));
  let base = range.length === 2 ? await resolveCommit(root, range[0]) : await git(root, "merge-base", main ?? "origin/main", tip);
  if (!(await ancestor(root, base, tip))) throw new QueueError("Train base must be an ancestor of its tip.");
  if ((await git(root, "rev-list", "--merges", `${base}..${tip}`))) throw new QueueError("Train contains merge commits; only a linear train is accepted.");
  if (base === tip) throw new QueueError("Train contains no commits.");
  await assertNonemptyTrain(root, base, tip);
  const assertMainBase = async (main) => {
    if (!(await ancestor(root, base, main))) throw new QueueError("Train base must be an ancestor of origin/main.");
  };
  if (o.commentFile && !(await readFile(resolve(cwd, o.commentFile), "utf8")).trim()) throw new QueueError("Comment file must not be empty.");
  if (!o.apply) {
    await assertMainBase(await resolveCommit(root, "origin/main"));
    report(`Dry-run: ${base}..${tip}; would fetch origin/main, rebase in a temporary worktree, push a unique land/${o.name}-<unique>-${tip.slice(0, 12)} branch, wait for exact-SHA FULL, fast-forward main, confirm ancestry and delete the landed branch${o.close.length ? `, then comment and close PRs ${o.close.join(",")}` : ""}.`);
    return;
  }
  await assertMainBase(main);
  const temp = await mkdtemp(join(tmpdir(), "serai-land-"));
  const worktree = join(temp, "train");
  let attached = false;
  try {
    await git(root, "worktree", "add", "--detach", worktree, tip);
    attached = true;
    for (let attempt = 1; attempt <= o.attempts; attempt++) {
      try {
        await git(worktree, "rebase", "--no-update-refs", "--reapply-cherry-picks", "--empty=keep", "--onto", main, base);
      } catch (error) {
        const conflicts = await git(worktree, "diff", "--name-only", "--diff-filter=U");
        await git(worktree, "rebase", "--abort").catch(() => {});
        if (conflicts) throw new QueueError(`Rebase conflict; train unchanged. Conflicting paths:\n${conflicts}`, EXIT.conflict);
        throw error;
      }
      tip = await resolveCommit(worktree, "HEAD");
      await assertNonemptyTrain(worktree, main, tip);
      base = main;
      await linkLandingDependencies(root, worktree);
      const branch = `land/${o.name}-${randomUUID()}-${tip.slice(0, 12)}`;
      report(`Candidate ${attempt}/${o.attempts}: ${branch} at ${tip}.`);
      await git(worktree, "push", "--no-follow-tags", "origin", `${tip}:refs/heads/${branch}`);
      await waitFull(worktree, repo, branch, tip, o, report);
      main = await fetchMain(root);
      if (main === base) {
        try { await git(worktree, "push", "--no-follow-tags", "origin", `${tip}:refs/heads/main`); }
        catch (error) {
          main = await fetchMain(root);
          if (main === base) throw error; // Transport/hook/authorization failure, not a stale candidate.
        }
        if (main === base) {
          await fetchMain(root);
          if (!(await ancestor(root, tip, "origin/main"))) throw new QueueError("Push returned success but origin/main does not contain the green SHA.");
          report(`Landed and confirmed: ${tip}.`);
          await git(worktree, "push", "--no-follow-tags", "origin", "--delete", branch);
          for (const number of o.close) {
            await command("gh", ["pr", "comment", number, "--body-file", resolve(cwd, o.commentFile), "--repo", repo], worktree);
            await command("gh", ["pr", "close", number, "--repo", repo], worktree);
          }
          return;
        }
      }
      report(`Main moved; retained ${branch}. Rebase and obtain a new FULL run.`);
    }
    throw new QueueError(`Main moved during all ${o.attempts} attempts; no stale green was landed.`, EXIT.mainMoved);
  } finally {
    if (attached) await git(root, "worktree", "remove", worktree);
    await rm(temp, { recursive: true, force: true });
  }
}

if (isMainModule(import.meta.url)) {
  landQueue(process.argv.slice(2)).catch(error => {
    console.error(error instanceof QueueError ? error.message : "Landing queue failed; inspect local state and retained candidate branches.");
    process.exitCode = error instanceof QueueError ? error.code : EXIT.error;
  });
}
