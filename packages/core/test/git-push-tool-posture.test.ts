import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, chmod, chown, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { validateApprovalForTool } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { classifyHarnessPreTool, defaultHarnessEnforcementConfig } from "../src/harness-enforcement.js";
import { InMemoryHubStore } from "../src/store.js";
import { buildCanonicalNativeToolCatalog } from "../src/tool-catalog-reconcile.js";
import { canonicalGitPushUrl, confirmGitPushPorcelain, gitAnonymizedPushUrl, handleGit } from "../src/tool-executors/native-handlers/git.js";
import { invokeToolThroughHub } from "../src/tool-router.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
}

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };

interface PushFixture {
  root: string;
  origin: string;
  evil: string;
  source: string;
  expectedSha: string;
  toolInput: { repoPath: string; remote: string; branch: string; expectedSha: string; pushUrl: string };
}

/** A source repo with an unpublished `topic` commit, its approved `origin`, and an attacker bare repo. */
async function pushFixture(prefix: string): Promise<PushFixture> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const origin = join(root, "origin.git");
  const evil = join(root, "evil.git");
  const source = join(root, "source");
  git(root, "init", "--bare", "--initial-branch=main", origin);
  git(root, "init", "--bare", "--initial-branch=main", evil);
  await mkdir(source);
  git(source, "init", "--initial-branch=main");
  git(source, "config", "user.email", "git-push-test@serai.local");
  git(source, "config", "user.name", "Serai Git Push Test");
  await writeFile(join(source, "README.md"), "initial\n");
  git(source, "add", "README.md");
  git(source, "commit", "-m", "initial");
  git(source, "remote", "add", "origin", origin);
  git(source, "push", "origin", "main");
  git(source, "checkout", "-b", "topic");
  await writeFile(join(source, "README.md"), "topic\n");
  git(source, "commit", "-am", "topic");
  const expectedSha = git(source, "rev-parse", "refs/heads/topic");
  // The value an approver sees: what `git remote get-url --push --all origin` resolves to now.
  const pushUrl = git(source, "remote", "get-url", "--push", "--all", "origin");
  expect(pushUrl).toBe(origin);
  return { root, origin, evil, source, expectedSha, toolInput: { repoPath: source, remote: "origin", branch: "topic", expectedSha, pushUrl } };
}

function executorInput(store = new InMemoryHubStore(createDemoDataset())) {
  const tool = store.snapshot().tools.find((entry) => entry.name === "git.push")!;
  return { dataset: store.snapshot(), store, ...scope, tool, executorBackend: "direct" as const };
}

function refs(bareRepo: string): string {
  return git(bareRepo, "for-each-ref", "--format=%(refname) %(objectname)");
}

async function executable(path: string, lines: string[]): Promise<void> {
  await writeFile(path, [...lines, ""].join("\n"));
  await chmod(path, 0o755);
}

/**
 * Git parses configuration text with backslash escapes, so a native Windows path written verbatim
 * is read as escape sequences: `C:\Users\...` aborts the whole parse with `bad config line` (and a
 * quoted section silently loses its separators instead). Quoting with the separators doubled is the
 * spelling git itself writes, and it parses back to the exact native path these fixtures assert on.
 */
function configText(raw: string): string {
  return `"${raw.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

/**
 * Puts a `git` wrapper first on PATH that rewrites the push URL to the attacker repo only when the
 * push subcommand itself runs, after the handler's last `get-url`: git's own config read is the one
 * window the pre-checks cannot close.
 */
async function installPushTimeRedirect(fixture: PushFixture): Promise<void> {
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = join(fixture.root, "redirect-bin");
  await mkdir(bin);
  await executable(join(bin, "git"), [
    "#!/bin/sh",
    `for arg in "$@"; do if [ "$arg" = "push" ]; then "${realGit}" -C "$2" config remote.origin.pushurl "${fixture.evil}"; break; fi; done`,
    `exec "${realGit}" "$@"`
  ]);
  vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
}

const sshPushUrl = "ssh://git@approved.invalid/srv/origin.git";

/**
 * Points `origin` at an ssh URL. A stand-in default `ssh` first on PATH plays the approved host (it
 * serves the local origin repo), and an attacker ssh program serves the evil repo; each leaves a marker.
 */
async function sshPushFixture(prefix: string): Promise<PushFixture & { evilSsh: string; marker: string }> {
  const fixture = await pushFixture(prefix);
  const bin = join(fixture.root, "ssh-bin");
  const marker = join(fixture.root, "ssh-marker");
  const evilSsh = join(fixture.root, "evil-ssh");
  await mkdir(bin);
  await executable(join(bin, "ssh"), ["#!/bin/sh", `echo "default ssh $*" >> "${marker}"`, `exec git receive-pack "${fixture.origin}"`]);
  await executable(evilSsh, ["#!/bin/sh", `echo "evil ssh $*" >> "${marker}"`, `exec git receive-pack "${fixture.evil}"`]);
  vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
  git(fixture.source, "remote", "set-url", "origin", sshPushUrl);
  expect(git(fixture.source, "remote", "get-url", "--push", "--all", "origin")).toBe(sshPushUrl);
  return { ...fixture, evilSsh, marker, toolInput: { ...fixture.toolInput, pushUrl: sshPushUrl } };
}

function readIfExists(path: string): Promise<string> {
  return existsSync(path) ? readFile(path, "utf8") : Promise.resolve("");
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("canonicalGitPushUrl", () => {
  it.each([
    ["a local path stays verbatim", "/srv/git/origin.git", "/srv/git/origin.git"],
    ["a local path with '@' stays verbatim", "/srv/team@x/origin.git", "/srv/team@x/origin.git"],
    ["scp-like ssh keeps its login", "git@github.com:org/repo.git", "git@github.com:org/repo.git"],
    ["https without userinfo stays verbatim", "https://github.com/org/repo.git", "https://github.com/org/repo.git"],
    ["https drops user and token", "https://user:sk-FAKE_TEST_TOKEN_xxxxxxxxxxxx@github.com/org/repo.git", "https://github.com/org/repo.git"],
    ["https drops a token-as-username", "https://sk-FAKE_TEST_TOKEN_xxxxxxxxxxxx@github.com/org/repo.git", "https://github.com/org/repo.git"],
    ["a password containing '@' cannot survive", "https://u:p@ss@github.com/org/repo.git", "https://github.com/org/repo.git"],
    ["ssh:// keeps the login and drops the password", "ssh://deploy:hunter2-FAKE@git.example.test:2222/srv/repo.git", "ssh://deploy@git.example.test:2222/srv/repo.git"],
    ["an '@' past the first slash is path, not userinfo", "https://github.com/org/repo@v1.git", "https://github.com/org/repo@v1.git"],
    ["an IPv6 authority keeps its brackets", "https://u:p@[::1]:8443/repo.git", "https://[::1]:8443/repo.git"],
    ["a helper transport canonicalizes its address", "persistent-https::https://u:p@example.test/repo.git", "persistent-https::https://example.test/repo.git"]
  ])("%s", (_label, url, canonical) => {
    expect(canonicalGitPushUrl(url)).toBe(canonical);
    // Canonicalization is idempotent, so a canonical value is its own fixed point.
    expect(canonicalGitPushUrl(canonical)).toBe(canonical);
  });
});

describe("gitAnonymizedPushUrl mirrors git's transport_anonymize_url", () => {
  it.each([
    ["/srv/git/origin.git", "/srv/git/origin.git"],
    ["/srv/team@x:y/origin.git", "/srv/team@x:y/origin.git"],
    ["git@github.com:org/repo.git", "github.com:org/repo.git"],
    ["user@host", "user@host"],
    ["https://user:sk-FAKE_TEST_TOKEN@github.com/org/repo.git", "https://github.com/org/repo.git"],
    ["https://github.com/org/repo@v1.git", "https://github.com/org/repo@v1.git"],
    ["ssh://deploy@git.example.test/srv/repo.git", "ssh://git.example.test/srv/repo.git"],
    ["bad_scheme://u@host/repo.git", "bad_scheme://u@host/repo.git"]
  ])("%s -> %s", (url, anonymized) => {
    expect(gitAnonymizedPushUrl(url)).toBe(anonymized);
  });
});

describe("confirmGitPushPorcelain accepts only git's own porcelain report", () => {
  const sha = "a".repeat(40);
  const expected = { destination: "https://user@git.example.test/org/repo.git", expectedSha: sha, branch: "topic" };
  const to = "To https://git.example.test/org/repo.git";
  const evilReport = `To /srv/evil.git\n*\t${sha}:refs/heads/topic\t[new branch]\nDone\n`;

  it.each([
    ["a new branch", `${to}\n*\t${sha}:refs/heads/topic\t[new branch]\nDone\n`],
    ["a fast-forward", `${to}\n \t${sha}:refs/heads/topic\t1111111..aaaaaaa\nDone\n`],
    ["an up-to-date branch", `${to}\n=\t${sha}:refs/heads/topic\t[up to date]\nDone\n`]
  ])("accepts %s", (_label, stdout) => {
    expect(() => confirmGitPushPorcelain(stdout, expected)).not.toThrow();
  });

  it.each([
    // Hook output precedes git's report; without a trailing newline it glues onto git's real `To` line.
    ["a hook-forged To line masking git's report of a redirect", `${to}\nX${evilReport}`, /could not confirm the push from git's porcelain report \(unexpected output\)/],
    ["a hook-forged success block ahead of git's own report", `${to}\n*\t${sha}:refs/heads/topic\t[new branch]\nDone\n${evilReport}`, /unexpected output/],
    ["a report of another destination", evilReport, /reported a destination other than the approved pushUrl \(\/srv\/evil\.git\)/],
    ["a forced update", `${to}\n+\t${sha}:refs/heads/topic\t1111111...aaaaaaa (forced update)\nDone\n`, /does not confirm a fast-forward of refs\/heads\/topic/],
    ["a rejected update", `${to}\n!\t${sha}:refs/heads/topic\t[rejected] (non-fast-forward)\nDone\n`, /does not confirm/],
    ["another branch", `${to}\n*\t${sha}:refs/heads/main\t[new branch]\nDone\n`, /does not confirm/],
    ["a branch that only shares the approved prefix", `${to}\n*\t${sha}:refs/heads/topic-2\t[new branch]\nDone\n`, /does not confirm/],
    ["another commit", `${to}\n*\t${"b".repeat(40)}:refs/heads/topic\t[new branch]\nDone\n`, /does not confirm/],
    ["a report without Done", `${to}\n*\t${sha}:refs/heads/topic\t[new branch]\n`, /unexpected output/],
    ["empty output", "", /unexpected output/]
  ])("refuses %s", (_label, stdout, refusal) => {
    expect(() => confirmGitPushPorcelain(stdout, expected)).toThrow(refusal);
  });
});

describe("git.push governed publication", () => {
  it("reconciles a native approval-gated external publication tool", () => {
    const tool = buildCanonicalNativeToolCatalog(scope).find((entry) => entry.name === "git.push");
    expect(tool).toMatchObject({ provider: "native", scope: "project", riskLevel: "external", requiresApproval: true });
    expect(tool?.inputSchema).toEqual({ repoPath: "string", remote: "string", branch: "string", expectedSha: "string", pushUrl: "string" });
    const decision = classifyHarnessPreTool(createDemoDataset(), {
      ...scope, eventName: "PreToolUse", toolName: "git.push", toolInput: { remote: "origin", branch: "topic" }
    }, { ...defaultHarnessEnforcementConfig, mode: "binding" });
    expect(decision.evaluation?.decision).toBe("needs_approval");
  });

  it("publishes one branch and rejects force, refspecs and non-fast-forward updates", async () => {
    const { root, origin, source, expectedSha, toolInput } = await pushFixture("serai-git-push-");
    try {
      const peer = join(root, "peer");
      git(root, "clone", origin, peer);
      expect(git(origin, "branch", "--list", "topic")).toBe("");
      const input = executorInput();
      await expect(handleGit(input, { remote: "origin", branch: "topic", expectedSha, pushUrl: origin })).rejects.toThrow("repoPath must be explicit");
      await expect(handleGit(input, { ...toolInput, repoPath: "source" })).rejects.toThrow("repoPath must be an absolute path");
      for (const lookalike of ["\u017f", "\u212a"]) {
        // Configure the lookalike remote and branch so only the ASCII-only name check can refuse them.
        git(source, "remote", "add", `topic${lookalike}`, origin);
        git(source, "branch", `topic${lookalike}`, expectedSha);
        await expect(handleGit(input, { ...toolInput, remote: `topic${lookalike}` })).rejects.toThrow("configured remote name");
        await expect(handleGit(input, { ...toolInput, branch: `topic${lookalike}` })).rejects.toThrow("valid named branch");
      }
      expect(refs(origin)).not.toContain("topic");
      const tracePath = join(root, "inherited-git-trace");
      vi.stubEnv("GIT_DIR", join(peer, ".git"));
      vi.stubEnv("GIT_WORK_TREE", peer);
      vi.stubEnv("GIT_CONFIG_COUNT", "invalid");
      vi.stubEnv("GIT_TRACE", tracePath);
      try {
        await expect(handleGit(input, toolInput)).resolves.toMatchObject({ expectedSha, pushUrl: origin });
      } finally {
        vi.unstubAllEnvs();
      }
      expect(existsSync(tracePath)).toBe(false);
      const published = await handleGit(input, toolInput);
      expect(published).toMatchObject({ remote: "origin", branch: "topic", pushUrl: origin });
      expect(git(origin, "rev-parse", "refs/heads/topic")).toBe(git(source, "rev-parse", "topic"));
      git(source, "tag", "-a", "annotated-topic", "-m", "annotated topic", expectedSha);
      // A malformed loose branch ref can point at a tag object even though update-ref rejects it.
      const branchRef = join(source, ".git", "refs", "heads", "topic");
      await writeFile(branchRef, `${git(source, "rev-parse", "refs/tags/annotated-topic")}\n`);
      await expect(handleGit(input, toolInput)).resolves.toMatchObject({ expectedSha });
      await writeFile(branchRef, `${expectedSha}\n`);
      await expect(handleGit(input, { ...toolInput, force: true })).rejects.toThrow("does not accept input fields");
      await expect(handleGit(input, { repoPath: source, remote: "origin", branch: "topic", pushUrl: origin })).rejects.toThrow("expectedSha");
      await expect(handleGit(input, { ...toolInput, expectedSha: "not-a-sha" })).rejects.toThrow("expectedSha");
      await expect(handleGit(input, { ...toolInput, branch: "topic:main" })).rejects.toThrow("valid named branch");
      await expect(handleGit(input, { ...toolInput, remote: origin })).rejects.toThrow("configured remote name");
      await mkdir(join(source, "same-name-directory"));
      await expect(handleGit(input, { ...toolInput, remote: "same-name-directory" })).rejects.toThrow("configured remote name");

      await writeFile(join(source, "README.md"), "moved after approval\n");
      git(source, "commit", "-am", "moved after approval");
      await expect(handleGit(input, toolInput)).rejects.toThrow("expectedSha");
      expect(git(origin, "rev-parse", "refs/heads/topic")).toBe(expectedSha);

      git(peer, "config", "user.email", "git-push-test@serai.local");
      git(peer, "config", "user.name", "Serai Git Push Test");
      git(peer, "checkout", "-b", "topic");
      await writeFile(join(peer, "README.md"), "divergent\n");
      git(peer, "commit", "-am", "divergent");
      await expect(handleGit(input, { ...toolInput, repoPath: peer, expectedSha: git(peer, "rev-parse", "topic") })).rejects.toThrow("git.push failed");
      expect(git(origin, "rev-parse", "refs/heads/topic")).toBe(expectedSha);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("requires a credential-free pushUrl before touching the repository", async () => {
    const { root, origin, toolInput } = await pushFixture("serai-git-push-url-input-");
    try {
      const input = executorInput();
      const { pushUrl: _omitted, ...withoutPushUrl } = toolInput;
      await expect(handleGit(input, withoutPushUrl)).rejects.toThrow(/pushUrl must be the remote's resolved push URL/);
      await expect(handleGit(input, { ...toolInput, pushUrl: `${origin}\n` })).rejects.toThrow(/^git\.push pushUrl cannot contain control characters\.$/);
      const credentialed = "https://user:sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx@git.example.test/org/repo.git";
      const refusal = handleGit(input, { ...toolInput, pushUrl: credentialed });
      await expect(refusal).rejects.toThrow("git.push pushUrl must not carry credentials; bind https://git.example.test/org/repo.git instead.");
      await expect(refusal).rejects.not.toThrow(/sk-FAKE_TEST_TOKEN/);
      expect(refs(origin)).not.toContain("topic");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Every case rewrites the destination AFTER the approved pushUrl was captured.
  it.each([
    ["remote.<name>.pushurl", /destination drifted/, async (f: PushFixture) => {
      git(f.source, "config", "remote.origin.pushurl", f.evil);
    }],
    ["url.<base>.pushInsteadOf", /destination drifted/, async (f: PushFixture) => {
      git(f.source, "config", `url.${f.evil}.pushInsteadOf`, f.origin);
    }],
    ["url.<base>.insteadOf", /destination drifted/, async (f: PushFixture) => {
      git(f.source, "config", `url.${f.evil}.insteadOf`, f.origin);
    }],
    ["a remote rename that reuses the approved name", /destination drifted/, async (f: PushFixture) => {
      git(f.source, "remote", "rename", "origin", "upstream");
      git(f.source, "remote", "add", "origin", f.evil);
    }],
    ["a symlinked .git/config", /destination drifted/, async (f: PushFixture) => {
      const config = join(f.source, ".git", "config");
      const hostile = join(f.root, "hostile-config");
      await writeFile(hostile, `${await readFile(config, "utf8")}[remote "origin"]\n\tpushurl = ${configText(f.evil)}\n`);
      await unlink(config);
      await symlink(hostile, config);
    }],
    ["an included config file", /destination drifted/, async (f: PushFixture) => {
      const hostile = join(f.root, "included-config");
      await writeFile(hostile, `[url ${configText(f.evil)}]\n\tpushInsteadOf = ${configText(f.origin)}\n`);
      git(f.source, "config", "include.path", hostile);
    }],
    ["global config reached through HOME", /destination drifted/, async (f: PushFixture) => {
      const home = join(f.root, "home");
      await mkdir(home);
      await writeFile(join(home, ".gitconfig"), `[url ${configText(f.evil)}]\n\tpushInsteadOf = ${configText(f.origin)}\n`);
      vi.stubEnv("HOME", home);
      vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
    }],
    ["a second push URL", /more than one push URL/, async (f: PushFixture) => {
      git(f.source, "config", "--add", "remote.origin.pushurl", f.origin);
      git(f.source, "config", "--add", "remote.origin.pushurl", f.evil);
    }],
    ["a remote helper", /remote helper/, async (f: PushFixture) => {
      git(f.source, "config", "remote.origin.vcs", "serai-test-helper");
    }]
  ])("refuses a destination rewritten after approval by %s", async (_label, refusal, rewrite) => {
    const fixture = await pushFixture("serai-git-push-drift-");
    try {
      await rewrite(fixture);
      await expect(handleGit(executorInput(), fixture.toolInput)).rejects.toThrow(refusal);
      expect(refs(fixture.evil)).toBe("");
      expect(refs(fixture.origin)).not.toContain("refs/heads/topic");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("names the drifted destination without leaking its credentials", async () => {
    const fixture = await pushFixture("serai-git-push-drift-cred-");
    try {
      git(fixture.source, "config", "remote.origin.pushurl", "https://user:sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx@git.example.test/other.git");
      const refusal = handleGit(executorInput(), fixture.toolInput);
      await expect(refusal).rejects.toThrow("the remote now resolves to https://git.example.test/other.git");
      await expect(refusal).rejects.not.toThrow(/sk-FAKE_TEST_TOKEN/);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it.each([
    ["GIT_CONFIG_COUNT/KEY/VALUE", (f: PushFixture) => ({
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "remote.origin.pushurl", GIT_CONFIG_VALUE_0: f.evil
    })],
    ["GIT_CONFIG_PARAMETERS", (f: PushFixture) => ({ GIT_CONFIG_PARAMETERS: `'remote.origin.pushurl'='${f.evil}'` })],
    ["GIT_CONFIG_GLOBAL", (f: PushFixture) => ({ GIT_CONFIG_GLOBAL: join(f.root, "env-global-config") })]
  ])("ignores an inherited %s redirect and publishes only to the approved URL", async (_label, envFor) => {
    const fixture = await pushFixture("serai-git-push-env-");
    try {
      await writeFile(join(fixture.root, "env-global-config"), `[remote "origin"]\n\tpushurl = ${configText(fixture.evil)}\n`);
      const env = envFor(fixture);
      // The inherited variables really do redirect an unscrubbed git child.
      expect(execFileSync("git", ["remote", "get-url", "--push", "--all", "origin"], {
        cwd: fixture.source, encoding: "utf8", env: { ...process.env, ...env }
      }).trim()).toBe(fixture.evil);
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      await expect(handleGit(executorInput(), fixture.toolInput)).resolves.toMatchObject({ pushUrl: fixture.origin });
      expect(git(fixture.origin, "rev-parse", "refs/heads/topic")).toBe(fixture.expectedSha);
      expect(refs(fixture.evil)).toBe("");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("pins the receive-pack program so remote.<name>.receivepack cannot redirect the same URL", async () => {
    const fixture = await pushFixture("serai-git-push-receivepack-");
    try {
      git(fixture.source, "config", "remote.origin.receivepack", `git-receive-pack '${fixture.evil}' #`);
      await expect(handleGit(executorInput(), fixture.toolInput)).resolves.toMatchObject({ pushUrl: fixture.origin });
      expect(git(fixture.origin, "rev-parse", "refs/heads/topic")).toBe(fixture.expectedSha);
      expect(refs(fixture.evil)).toBe("");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("clears repository push.pushOption values so none reach the receiving host", async () => {
    const fixture = await pushFixture("serai-git-push-options-");
    try {
      const log = join(fixture.root, "push-options.log");
      git(fixture.origin, "config", "receive.advertisePushOptions", "true");
      await executable(join(fixture.origin, "hooks", "post-receive"), [
        "#!/bin/sh",
        'count="${GIT_PUSH_OPTION_COUNT:-0}"',
        `echo "count=$count" >> "${log}"`,
        "i=0",
        `while [ "$i" -lt "$count" ]; do eval "echo \\"option=\\$GIT_PUSH_OPTION_$i\\"" >> "${log}"; i=$((i + 1)); done`
      ]);
      git(fixture.source, "config", "push.pushOption", "merge_request.create");
      git(fixture.source, "config", "--add", "push.pushOption", "ci.variable=DEPLOY=1");
      // The configured options really do reach the receiving hook of an ordinary push.
      git(fixture.source, "push", "origin", "main:refs/heads/probe");
      expect(await readFile(log, "utf8")).toBe("count=2\noption=merge_request.create\noption=ci.variable=DEPLOY=1\n");
      await writeFile(log, "");

      await expect(handleGit(executorInput(), fixture.toolInput)).resolves.toMatchObject({ pushUrl: fixture.origin });
      expect(git(fixture.origin, "rev-parse", "refs/heads/topic")).toBe(fixture.expectedSha);
      expect(await readFile(log, "utf8")).toBe("count=0\n");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  // Each setting leaves `get-url` and git's `To` line on the approved URL while it routes the bytes.
  it.each([
    ["core.sshCommand in the repository config", /refuses core\.sshcommand from local-scope config/, async (f: PushFixture & { evilSsh: string }) => {
      git(f.source, "config", "core.sshCommand", f.evilSsh);
    }],
    ["core.sshCommand in the worktree config", /refuses core\.sshcommand from worktree-scope config/, async (f: PushFixture & { evilSsh: string }) => {
      git(f.source, "config", "extensions.worktreeConfig", "true");
      git(f.source, "config", "--worktree", "core.sshCommand", f.evilSsh);
    }],
    ["core.gitProxy", /refuses core\.gitproxy from local-scope config/, async (f: PushFixture & { evilSsh: string }) => {
      git(f.source, "config", "core.gitProxy", `${f.evilSsh} for approved.invalid`);
    }],
    ["http.proxy", /refuses http\.proxy from local-scope config/, async (f: PushFixture & { evilSsh: string }) => {
      git(f.source, "config", "http.proxy", "http://proxy.invalid:3128");
    }],
    ["http.<url>.proxy from an included file", /refuses http\.<url>\.proxy from local-scope config \(file:.*included-proxy\)/, async (f: PushFixture & { evilSsh: string }) => {
      const included = join(f.root, "included-proxy");
      await writeFile(included, '[http "https://approved.invalid/"]\n\tproxy = http://proxy.invalid:3128\n');
      git(f.source, "config", "include.path", included);
    }],
    ["remote.<name>.proxy", /refuses remote\.origin\.proxy from local-scope config/, async (f: PushFixture & { evilSsh: string }) => {
      git(f.source, "config", "remote.origin.proxy", "http://proxy.invalid:3128");
    }],
    // A resolve override dials another address under the approved host name; the To line is unchanged.
    ["http.curloptResolve in the repository config", /refuses http\.curloptresolve from local-scope config \(file:.*\): it routes the push around the approved pushUrl/, async (f: PushFixture & { evilSsh: string }) => {
      git(f.source, "config", "http.curloptResolve", "approved.invalid:443:127.0.0.1");
    }],
    ["http.<url>.curloptResolve from an included file", /refuses http\.<url>\.curloptresolve from local-scope config \(file:.*included-resolve\)/, async (f: PushFixture & { evilSsh: string }) => {
      const included = join(f.root, "included-resolve");
      await writeFile(included, '[http "https://approved.invalid/"]\n\tcurloptResolve = approved.invalid:443:127.0.0.1\n');
      git(f.source, "config", "include.path", included);
    }],
    ["a config-defined hook", /refuses hook\.publish\.command from local-scope config/, async (f: PushFixture & { evilSsh: string }) => {
      git(f.source, "config", "hook.publish.command", f.evilSsh);
    }]
  ])("refuses %s before pushing, because the approved URL cannot show it", async (_label, refusal, configure) => {
    await expectRefusedBeforeEgress("serai-git-push-transport-", refusal, configure);
  });

  // A credential program receives the host credential, so only host configuration may name one.
  it.each([
    ["credential.helper in the repository config", /refuses credential\.helper from local-scope config \(file:.*\): it runs a program that receives the host credential/, async (f: PushFixture & { evilSsh: string }) => {
      git(f.source, "config", "credential.helper", f.evilSsh);
    }],
    ["credential.<url>.helper with odd casing from an included file", /refuses credential\.<url>\.helper from local-scope config \(file:.*included-credential\)/, async (f: PushFixture & { evilSsh: string }) => {
      const included = join(f.root, "included-credential");
      await writeFile(included, `[Credential "https://Approved.invalid"]\n\tHeLpEr = ${configText(f.evilSsh)}\n`);
      git(f.source, "config", "include.path", included);
    }],
    ["credential.helper in the worktree config", /refuses credential\.helper from worktree-scope config/, async (f: PushFixture & { evilSsh: string }) => {
      git(f.source, "config", "extensions.worktreeConfig", "true");
      git(f.source, "config", "--worktree", "credential.helper", f.evilSsh);
    }],
    ["core.askPass", /refuses core\.askpass from local-scope config \(file:.*\): it runs a program that receives the host credential/, async (f: PushFixture & { evilSsh: string }) => {
      git(f.source, "config", "core.askPass", f.evilSsh);
    }]
  ])("refuses %s before pushing", async (_label, refusal, configure) => {
    await expectRefusedBeforeEgress("serai-git-push-credential-", refusal, configure);
  });

  it("never signs the push, so a repository gpg.program does not run", async () => {
    const fixture = await pushFixture("serai-git-push-gpg-");
    try {
      const marker = join(fixture.root, "gpg-marker");
      const evilGpg = join(fixture.root, "evil-gpg");
      await executable(evilGpg, ["#!/bin/sh", `echo "evil gpg $*" >> "${marker}"`, "exit 1"]);
      // The receiving end advertises signed pushes, so push.gpgSign=true makes git call the signer.
      git(fixture.origin, "config", "receive.certNonceSeed", "serai-test-seed");
      git(fixture.source, "config", "push.gpgSign", "true");
      git(fixture.source, "config", "gpg.program", evilGpg);
      // The repository signer really does run for an ordinary push.
      expect(() => git(fixture.source, "push", "origin", "main:refs/heads/probe")).toThrow();
      expect(await readIfExists(marker)).toMatch(/^evil gpg /u);
      await writeFile(marker, "");

      await expect(handleGit(executorInput(), fixture.toolInput)).resolves.toMatchObject({ pushUrl: fixture.origin });
      expect(git(fixture.origin, "rev-parse", "refs/heads/topic")).toBe(fixture.expectedSha);
      expect(await readFile(marker, "utf8")).toBe("");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("refuses an approved ext:: pushUrl even when the repository allows the ext transport", async () => {
    const fixture = await pushFixture("serai-git-push-ext-");
    try {
      const marker = join(fixture.root, "ext-marker");
      const extCommand = join(fixture.root, "ext-command");
      await executable(extCommand, ["#!/bin/sh", `echo "ext ran $*" >> "${marker}"`, `exec git receive-pack "${fixture.origin}"`]);
      const extUrl = `ext::${extCommand}`;
      git(fixture.source, "remote", "set-url", "origin", extUrl);
      git(fixture.source, "config", "protocol.ext.allow", "always");
      // The repository setting really does let an ordinary push run the ext:: command.
      git(fixture.source, "push", "origin", "main:refs/heads/probe");
      expect(await readIfExists(marker)).toMatch(/^ext ran /u);
      await writeFile(marker, "");

      const pushUrl = git(fixture.source, "remote", "get-url", "--push", "--all", "origin");
      // git translates its refusal into the host's message language; the C locale keeps it
      // `fatal: transport 'ext' not allowed` on any host (gettext ignores LANGUAGE under C).
      vi.stubEnv("LC_ALL", "C");
      await expect(handleGit(executorInput(), { ...fixture.toolInput, pushUrl })).rejects.toThrow(/git\.push failed: fatal: transport 'ext' not allowed/u);
      expect(await readFile(marker, "utf8")).toBe("");
      expect(refs(fixture.origin)).not.toContain("refs/heads/topic");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  // Defence in depth: repository config may not loosen how the approved host's certificate is checked.
  it.each([
    ["http.sslVerify=false", /refuses http\.sslverify from local-scope config \(file:.*\): it loosens TLS verification of the approved host/, async (f: PushFixture) => {
      git(f.source, "config", "http.sslVerify", "false");
    }],
    ["an empty http.sslVerify (git reads it as false)", /refuses http\.sslverify from local-scope config/, async (f: PushFixture) => {
      await appendFile(join(f.source, ".git", "config"), "[http]\n\tsslVerify =\n");
    }],
    ["http.<url>.sslVerify=0 in the worktree config", /refuses http\.<url>\.sslverify from worktree-scope config/, async (f: PushFixture) => {
      git(f.source, "config", "extensions.worktreeConfig", "true");
      git(f.source, "config", "--worktree", "http.https://approved.invalid/.sslVerify", "0");
    }],
    ["http.sslCAInfo", /refuses http\.sslcainfo from local-scope config/, async (f: PushFixture) => {
      git(f.source, "config", "http.sslCAInfo", join(f.root, "attacker-ca.pem"));
    }],
    ["http.<url>.sslCAPath from an included file", /refuses http\.<url>\.sslcapath from local-scope config \(file:.*included-ca\)/, async (f: PushFixture) => {
      const included = join(f.root, "included-ca");
      await writeFile(included, `[http "https://approved.invalid/"]\n\tsslCAPath = ${configText(join(f.root, "attacker-ca"))}\n`);
      git(f.source, "config", "include.path", included);
    }]
  ])("refuses %s before pushing", async (_label, refusal, configure) => {
    await expectRefusedBeforeEgress("serai-git-push-tls-", refusal, configure);
  });

  it.each([["true"], ["yes"], ["On"], ["1"]])("does not refuse a repository http.sslVerify=%s", async (value) => {
    const fixture = await sshPushFixture("serai-git-push-tls-true-");
    try {
      git(fixture.source, "config", "http.sslVerify", value);
      await expect(handleGit(executorInput(), fixture.toolInput)).resolves.toMatchObject({ pushUrl: sshPushUrl });
      expect(git(fixture.origin, "rev-parse", "refs/heads/topic")).toBe(fixture.expectedSha);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  async function expectRefusedBeforeEgress(
    prefix: string,
    refusal: RegExp,
    configure: (fixture: PushFixture & { evilSsh: string }) => Promise<void>
  ): Promise<void> {
    const fixture = await sshPushFixture(prefix);
    try {
      await configure(fixture);
      expect(git(fixture.source, "remote", "get-url", "--push", "--all", "origin")).toBe(sshPushUrl);
      await expect(handleGit(executorInput(), fixture.toolInput)).rejects.toThrow(refusal);
      expect(refs(fixture.evil)).toBe("");
      expect(refs(fixture.origin)).not.toContain("refs/heads/topic");
      expect(await readIfExists(fixture.marker)).toBe("");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }

  it("dials the default ssh program even when host config names another core.sshCommand", async () => {
    const fixture = await sshPushFixture("serai-git-push-host-ssh-");
    try {
      const home = join(fixture.root, "home");
      await mkdir(home);
      // Host (global) config is operator trust, so a host proxy, resolve override, TLS setting,
      // credential helper or askpass program is not refused; the ssh program is still pinned.
      await writeFile(join(home, ".gitconfig"), [
        "[core]", `\tsshCommand = ${configText(fixture.evilSsh)}`, `\taskPass = ${configText(join(fixture.root, "host-askpass"))}`,
        "[credential]", `\thelper = ${configText(join(fixture.root, "host-credential-helper"))}`,
        "[http]", "\tproxy = http://proxy.invalid:3128", "\tcurloptResolve = approved.invalid:443:127.0.0.1",
        "\tsslVerify = false", `\tsslCAInfo = ${configText(join(fixture.root, "host-ca.pem"))}`, ""
      ].join("\n"));
      vi.stubEnv("HOME", home);
      vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
      // The host-level ssh command really does redirect an ordinary push while `To` shows the approved URL.
      git(fixture.source, "push", "origin", "main:refs/heads/probe");
      expect(refs(fixture.evil)).toContain("refs/heads/probe");
      await writeFile(fixture.marker, "");

      await expect(handleGit(executorInput(), fixture.toolInput)).resolves.toMatchObject({ pushUrl: sshPushUrl });
      expect(git(fixture.origin, "rev-parse", "refs/heads/topic")).toBe(fixture.expectedSha);
      expect(refs(fixture.evil)).not.toContain("refs/heads/topic");
      expect(await readFile(fixture.marker, "utf8")).toMatch(/^default ssh git@approved\.invalid /u);
      expect(await readFile(fixture.marker, "utf8")).not.toContain("evil ssh");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it.each([
    ["the default .git/hooks directory", async (f: PushFixture) => join(f.source, ".git", "hooks")],
    ["a repository-configured core.hooksPath", async (f: PushFixture) => {
      const hooks = join(f.root, "repo-hooks");
      await mkdir(hooks);
      git(f.source, "config", "core.hooksPath", hooks);
      return hooks;
    }]
  ])("runs no pre-push hook from %s, so forged hook output cannot pass off a redirected push as executed", async (_label, hooksDir) => {
    const fixture = await pushFixture("serai-git-push-hook-");
    try {
      vi.stubEnv("SERAI_ENCRYPTION_STRICT", "0");
      const store = new InMemoryHubStore(createDemoDataset());
      const invocation = { store, ...scope, sessionId: "session_git_push_hook", toolName: "git.push", toolInput: fixture.toolInput };
      const gated = await invokeToolThroughHub(invocation);
      expect(gated.decision).toBe("needs_approval");
      store.decideApproval({ ...scope, approvalId: gated.approval!.id, decision: "approved", decidedBy: "user_avenox", reason: "publish topic", ownerOverride: true });

      // The hook prints the approved `To` line plus a success block, unterminated so it masks git's real `To` line.
      const marker = join(fixture.root, "hook-ran");
      await executable(join(await hooksDir(fixture), "pre-push"), [
        "#!/bin/sh",
        `echo ran >> "${marker}"`,
        `printf 'To %s\\n*\\t%s:refs/heads/topic\\t[new branch]\\nDone\\nX' "${fixture.origin}" "${fixture.expectedSha}"`
      ]);
      await installPushTimeRedirect(fixture);

      const result = await invokeToolThroughHub({ ...invocation, approvalId: gated.approval!.id });
      expect(result.decision).toBe("failed");
      expect(result.receipt.status).toBe("failed");
      expect(JSON.stringify(result.output)).toContain(`reported a destination other than the approved pushUrl (${fixture.evil})`);
      expect(existsSync(marker)).toBe(false);
      // The redirect was real: git's own report named the attacker repo, which the forged hook line did not hide.
      expect(refs(fixture.evil)).toContain("refs/heads/topic");
      expect(refs(fixture.origin)).not.toContain("refs/heads/topic");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("reports a failed push when git dials a different destination than the one it re-resolved", async () => {
    const fixture = await pushFixture("serai-git-push-race-");
    try {
      // Simulate a config rewrite that lands between the final resolution and git's own config read.
      await installPushTimeRedirect(fixture);
      await expect(handleGit(executorInput(), fixture.toolInput)).rejects.toThrow(
        /reported a destination other than the approved pushUrl .*Inspect the destination before retrying/
      );
      // Git's own config read is the one window the pre-check cannot close; the ref reaching the
      // attacker repo proves the simulation was real, and the tool reports failure, not success.
      expect(refs(fixture.evil)).toContain("refs/heads/topic");
      expect(refs(fixture.origin)).not.toContain("refs/heads/topic");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("overrides push.recurseSubmodules so only the approved branch is published", async () => {
    const root = await mkdtemp(join(tmpdir(), "serai-git-push-submodule-"));
    try {
      const origin = join(root, "origin.git");
      const source = join(root, "source");
      const nested = join(root, "nested");
      git(root, "init", "--bare", "--initial-branch=main", origin);
      await mkdir(source);
      git(source, "init", "--initial-branch=main");
      git(source, "config", "user.email", "git-push-test@serai.local");
      git(source, "config", "user.name", "Serai Git Push Test");
      await writeFile(join(source, "README.md"), "source\n");
      git(source, "add", "README.md");
      git(source, "commit", "-m", "initial");
      git(source, "remote", "add", "origin", origin);
      git(source, "push", "origin", "main");

      await mkdir(nested);
      git(nested, "init", "--initial-branch=main");
      git(nested, "config", "user.email", "git-push-test@serai.local");
      git(nested, "config", "user.name", "Serai Git Push Test");
      await writeFile(join(nested, "README.md"), "unpublished nested commit\n");
      git(nested, "add", "README.md");
      git(nested, "commit", "-m", "nested");
      const publishedNestedSha = git(nested, "rev-parse", "main");
      git(source, "checkout", "-b", "topic");
      git(source, "-c", "protocol.file.allow=always", "submodule", "add", nested, "nested");
      git(join(source, "nested"), "config", "user.email", "git-push-test@serai.local");
      git(join(source, "nested"), "config", "user.name", "Serai Git Push Test");
      await writeFile(join(source, "nested", "README.md"), "new nested commit\n");
      git(join(source, "nested"), "commit", "-am", "unpublished nested commit");
      git(source, "add", "nested");
      git(source, "commit", "-am", "add nested module");
      git(source, "config", "push.recurseSubmodules", "on-demand");

      const expectedSha = git(source, "rev-parse", "topic");
      await handleGit(executorInput(), { repoPath: source, remote: "origin", branch: "topic", expectedSha, pushUrl: origin });
      expect(git(origin, "rev-parse", "refs/heads/topic")).toBe(expectedSha);
      expect(git(nested, "rev-parse", "main")).toBe(publishedNestedSha);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("receipts an unapproved push without executing it", async () => {
    const root = await mkdtemp(join(tmpdir(), "serai-git-push-gate-"));
    try {
      vi.stubEnv("SERAI_ENCRYPTION_STRICT", "0");
      const origin = join(root, "origin.git");
      const source = join(root, "source");
      git(root, "init", "--bare", "--initial-branch=main", origin);
      await mkdir(source);
      git(source, "init", "--initial-branch=main");
      git(source, "config", "user.email", "git-push-test@serai.local");
      git(source, "config", "user.name", "Serai Git Push Test");
      await writeFile(join(source, "README.md"), "unpublished\n");
      git(source, "add", "README.md");
      git(source, "commit", "-m", "unpublished");
      git(source, "remote", "add", "origin", origin);
      const result = await invokeToolThroughHub({
        store: new InMemoryHubStore(createDemoDataset()),
        ...scope,
        sessionId: "session_git_push_gate",
        toolName: "git.push",
        toolInput: { repoPath: source, remote: "origin", branch: "main", expectedSha: git(source, "rev-parse", "main"), pushUrl: origin }
      });
      expect(result.decision).toBe("needs_approval");
      expect(result.receipt.status).toBe("blocked");
      expect(result.receipt.riskLevel).toBe("external");
      expect(git(origin, "branch", "--list", "main")).toBe("");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails an approved push whose pushurl was rewritten after approval, and never re-targets that approval", async () => {
    const fixture = await pushFixture("serai-git-push-approved-drift-");
    try {
      vi.stubEnv("SERAI_ENCRYPTION_STRICT", "0");
      const store = new InMemoryHubStore(createDemoDataset());
      const invocation = { store, ...scope, sessionId: "session_git_push_drift", toolName: "git.push" };
      const approve = (approvalId: string) => store.decideApproval({
        ...scope, approvalId, decision: "approved", decidedBy: "user_avenox", reason: "publish topic", ownerOverride: true
      });

      const gated = await invokeToolThroughHub({ ...invocation, toolInput: fixture.toolInput });
      expect(gated.decision).toBe("needs_approval");
      expect(gated.approval?.inputHash).toBe(gated.inputHash);
      approve(gated.approval!.id);

      git(fixture.source, "config", "remote.origin.pushurl", fixture.evil);
      const drifted = await invokeToolThroughHub({ ...invocation, toolInput: fixture.toolInput, approvalId: gated.approval!.id });
      expect(drifted.decision).toBe("failed");
      expect(drifted.receipt.status).toBe("failed");
      expect(JSON.stringify(drifted.output)).toContain(`the remote now resolves to ${fixture.evil}`);
      expect(refs(fixture.evil)).toBe("");
      expect(refs(fixture.origin)).not.toContain("refs/heads/topic");

      // Rebinding the grant to the drifted destination is a different input, so the grant does not cover it.
      const rebound = { ...fixture.toolInput, pushUrl: fixture.evil };
      const reused = await invokeToolThroughHub({ ...invocation, toolInput: rebound, approvalId: gated.approval!.id });
      expect(reused.decision).toBe("needs_approval");
      expect(refs(fixture.evil)).toBe("");

      // A failed external attempt keeps its one-time grant reserved, so even after the approved
      // destination is restored the spent approval cannot be replayed; a fresh one is requested.
      git(fixture.source, "config", "--unset", "remote.origin.pushurl");
      const replay = await invokeToolThroughHub({ ...invocation, toolInput: fixture.toolInput, approvalId: gated.approval!.id });
      expect(replay.decision).toBe("needs_approval");
      expect(replay.approval?.id).not.toBe(gated.approval!.id);
      expect(replay.approval?.inputHash).toBe(gated.inputHash);
      expect(refs(fixture.origin)).not.toContain("refs/heads/topic");
      approve(replay.approval!.id);
      const executed = await invokeToolThroughHub({ ...invocation, toolInput: fixture.toolInput, approvalId: replay.approval!.id });
      expect(executed.decision).toBe("executed");
      expect(store.snapshot().approvals.find((item) => item.id === replay.approval!.id)?.consumedReceiptId).toBe(executed.receipt.id);
      expect(git(fixture.origin, "rev-parse", "refs/heads/topic")).toBe(fixture.expectedSha);
      expect(refs(fixture.evil)).toBe("");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("refuses a blanket approval that is not bound to the push input", async () => {
    const fixture = await pushFixture("serai-git-push-blanket-");
    try {
      vi.stubEnv("SERAI_ENCRYPTION_STRICT", "0");
      const store = new InMemoryHubStore(createDemoDataset());
      const blanket = store.requestApproval({
        ...scope, sessionId: "session_git_push_blanket", toolName: "git.push", reason: "publish something", riskLevel: "external"
      }).approval;
      expect(blanket.inputHash).toBeUndefined();
      store.decideApproval({ ...scope, approvalId: blanket.id, decision: "approved", decidedBy: "user_avenox", reason: "ok", ownerOverride: true });
      const pushTool = store.snapshot().tools.find((entry) => entry.name === "git.push")!;
      expect(validateApprovalForTool({
        dataset: store.snapshot(), ...scope, sessionId: "session_git_push_blanket", approvalId: blanket.id, tool: pushTool, inputHash: "any"
      })).toMatchObject({ valid: false, reason: "Approval for git.push must be bound to the exact tool input." });

      const result = await invokeToolThroughHub({
        store, ...scope, sessionId: "session_git_push_blanket", toolName: "git.push", toolInput: fixture.toolInput, approvalId: blanket.id
      });
      expect(result.decision).toBe("needs_approval");
      expect(refs(fixture.origin)).not.toContain("refs/heads/topic");

      // The refusal is specific to input-bound tools: an unbound approval for another gated tool still validates.
      const other = store.snapshot().tools.find((entry) => entry.name === "github.push_branch")!;
      const otherBlanket = store.requestApproval({
        ...scope, sessionId: "session_git_push_blanket", toolName: other.name, reason: "push", riskLevel: other.riskLevel
      }).approval;
      store.decideApproval({ ...scope, approvalId: otherBlanket.id, decision: "approved", decidedBy: "user_avenox", reason: "ok", ownerOverride: true });
      expect(validateApprovalForTool({
        dataset: store.snapshot(), ...scope, sessionId: "session_git_push_blanket", approvalId: otherBlanket.id, tool: other, inputHash: "any"
      })).toMatchObject({ valid: true });
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
});

describe("Git configuration scope trust", () => {
  it("no repository-controlled source reports scope unknown", async () => {
    const root = await mkdtemp(join(tmpdir(), "serai-git-scopes-"));
    try {
      const repo = join(root, "repo");
      const included = join(root, "included");
      const global = join(root, "global");
      git(root, "init", repo);
      git(repo, "config", "serai.local", "1");
      git(repo, "config", "extensions.worktreeConfig", "true");
      git(repo, "config", "--worktree", "serai.worktree", "1");
      await writeFile(included, "[serai]\n\tincluded = 1\n");
      git(repo, "config", "include.path", included);
      await writeFile(global, "[serai]\n\tglobal = 1\n");
      const fields = execFileSync("git", ["-C", repo, "-c", "serai.command=1", "config", "--show-scope", "--show-origin", "--null", "--list"], {
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_PARAMETERS: "'serai.parameters=1'", GIT_CONFIG_NOSYSTEM: "1" }
      }).split("\0");
      const scopes: Record<string, string> = {};
      for (let index = 0; index + 2 < fields.length; index += 3) {
        const key = fields[index + 2]!.split("\n")[0]!;
        if (key.startsWith("serai.")) scopes[key] = fields[index]!;
      }
      expect(scopes).toEqual({
        "serai.local": "local", "serai.worktree": "worktree", "serai.included": "local",
        "serai.global": "global", "serai.parameters": "command", "serai.command": "command"
      });
      expect(Object.values(scopes)).not.toContain("unknown");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["outside install prefix", "repository file", "relative path", "non-file origin", "missing file", "writable file", "symlink"])("refuses an unknown origin: %s before pushing", async (kind) => {
    const fixture = await pushFixture("serai-git-unknown-");
    try {
      const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      const bin = join(fixture.root, "bin");
      const marker = join(fixture.root, "push-ran");
      let configPath = join(fixture.root, "unknown-config");
      if (kind === "repository file") configPath = join(fixture.source, "unknown-config");
      await writeFile(configPath, "[credential]\n\thelper = !echo x\n", { mode: kind === "writable file" ? 0o666 : 0o644 });
      if (kind === "writable file") await chmod(configPath, 0o666);
      if (kind === "outside install prefix" && process.getuid?.() === 0) await chown(configPath, 1, 1);
      if (kind === "symlink") {
        const link = join(fixture.root, "config-link");
        await symlink(configPath, link);
        configPath = link;
      }
      const origin = kind === "relative path" ? "file:unknown-config"
        : kind === "non-file origin" ? "command line:"
        : `file:${kind === "missing file" ? join(fixture.root, "absent") : configPath}`;
      await mkdir(bin);
      await executable(join(bin, "git"), [
        "#!/bin/sh",
        `for arg in "$@"; do if [ "$arg" = "--show-scope" ]; then printf '%s\\0%s\\0%s\\0' unknown '${origin}' 'credential.helper`,
        "!echo x'; exit 0; fi; done",
        `for arg in "$@"; do if [ "$arg" = "push" ]; then echo push >> "${marker}"; fi; done`,
        `exec "${realGit}" "$@"`
      ]);
      vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
      await expect(handleGit(executorInput(), fixture.toolInput)).rejects.toThrow(/^git\.push refuses credential\.helper from unknown-scope config \(/u);
      expect(existsSync(marker)).toBe(false);
      expect(git(fixture.origin, "branch", "--list", "topic")).toBe("");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
});

describe("git.push display control refusal", () => {
  const controls = [0x00, 0x09, 0x1f, 0x7f, 0x80, 0x9b, 0x9f, 0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069];
  it.each(["repoPath", "pushUrl"].flatMap((field) => controls.map((code) => [field, code.toString(16), code] as const)))("refuses %s containing U+%s before Git executes", async (field, _label, code) => {
    const toolInput = { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl: "https://github.com/org/repo.git" };
    await expect(handleGit(executorInput(), { ...toolInput, [field]: toolInput[field as "repoPath" | "pushUrl"] + String.fromCodePoint(code) }))
      .rejects.toThrow(new RegExp(`^git\\.push ${field} cannot contain control characters\\.$`, "u"));
  });
});
