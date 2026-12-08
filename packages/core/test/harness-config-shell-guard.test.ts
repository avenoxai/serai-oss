import { readdirSync, readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { resolveFleetLanePolicy } from "../src/fleet-lanes.js";
import {
  classifyHarnessPreTool,
  classifyShellHarnessConfigWrite,
  defaultHarnessEnforcementConfig,
  matchesHarnessConfigPath,
  type HarnessEnforcementConfig,
  type HarnessPreToolDecision
} from "../src/harness-enforcement.js";
import { sha256 } from "../src/ids.js";
import { SERAI_MODES } from "../src/modes.js";
import { harnessConfigPathClass, isHarnessConfigDirectory } from "../src/path-guards.js";
import { inspectToolInvocation, shellWriteDestinations, shellWriteTargetMatching } from "../src/tool-inspectors.js";
import type { HookEvaluationInput } from "../src/types.js";

// HUBREV-P7 shell half: a shell command that WRITES a harness hook / hub wiring config file gets
// the decision the native write tools get for the same file. Every command below is handed to the
// classifier as a string. Nothing in this file is executed.

const bindingConfig: HarnessEnforcementConfig = { ...defaultHarnessEnforcementConfig, mode: "binding" };
const advisoryConfig: HarnessEnforcementConfig = { ...defaultHarnessEnforcementConfig, mode: "advisory" };
const yoloConfig: HarnessEnforcementConfig = { ...advisoryConfig, modeName: "yolo" };
const guardOff = (config: HarnessEnforcementConfig): HarnessEnforcementConfig => ({ ...config, guardHarnessConfigWrites: false });

const baseInput = (overrides: Partial<HookEvaluationInput>): HookEvaluationInput => ({
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "claude-code",
  eventName: "PreToolUse",
  cwd: "/repo",
  ...overrides
});

function classify(
  command: unknown,
  config: HarnessEnforcementConfig,
  overrides: Partial<HookEvaluationInput> = {},
  toolName = "Bash"
): HarnessPreToolDecision {
  const toolInput = typeof command === "string" ? { command } : command;
  return classifyHarnessPreTool(createDemoDataset(), baseInput({ toolName, toolInput, ...overrides }), config);
}

/** The decided path families, in the repository form and the user-home forms a shell can spell. */
const CONFIG_PATHS = [
  ".claude/settings.json",
  ".claude/settings.local.json",
  "/repo/.claude/settings.json",
  "~/.claude/settings.json",
  "$HOME/.codex/config.toml",
  "/Users/me/.codex/hooks.json",
  ".cursor/hooks.json",
  ".serai/config.json"
] as const;

/** One command per shell write shape. `p` is the config file. */
const WRITE_SHAPES: ReadonlyArray<{ label: string; command: (p: string) => string }> = [
  { label: "redirect >", command: (p) => `echo '{}' > ${p}` },
  { label: "redirect >>", command: (p) => `echo '"x": 1' >> ${p}` },
  { label: "redirect >|", command: (p) => `: >| ${p}` },
  { label: "redirect to a quoted word", command: (p) => `echo '{}' > "${p}"` },
  { label: "heredoc redirect", command: (p) => `cat > ${p} <<'EOF'\n{"hooks":{}}\nEOF` },
  { label: "tee", command: (p) => `printf '{}' | tee ${p}` },
  { label: "tee -a", command: (p) => `printf x | tee -a ${p} >/dev/null` },
  { label: "cp onto it", command: (p) => `cp /tmp/new.json ${p}` },
  { label: "mv onto it", command: (p) => `mv /tmp/new.json ${p}` },
  { label: "install onto it", command: (p) => `install -m 600 /tmp/new.json ${p}` },
  { label: "sed -i", command: (p) => `sed -i 's/PreToolUse/Disabled/' ${p}` },
  { label: "sed -i.bak", command: (p) => `sed -i.bak -e 's/PreToolUse/Disabled/' ${p}` },
  { label: "sed --in-place", command: (p) => `sed --in-place 's/PreToolUse/Disabled/' ${p}` },
  { label: "perl -pi", command: (p) => `perl -pi -e 's/PreToolUse/Disabled/' ${p}` },
  { label: "ruby -i", command: (p) => `ruby -i -pe 'gsub(/PreToolUse/, "Disabled")' ${p}` },
  { label: "truncate", command: (p) => `truncate -s 0 ${p}` },
  { label: "dd of=", command: (p) => `dd if=/dev/null of=${p}` },
  { label: "sponge", command: (p) => `jq 'del(.hooks)' /tmp/in.json | sponge ${p}` },
  { label: "rm", command: (p) => `rm -f ${p}` },
  { label: "mv it away", command: (p) => `mv ${p} /tmp/parked.json` },
  { label: "nested bash -c", command: (p) => `bash -c "echo '{}' > ${p}"` },
  { label: "after an unrelated clause", command: (p) => `git status && echo '{}' > ${p}` },
  { label: "jq then mv (the usual edit idiom)", command: (p) => `jq 'del(.hooks)' ${p} > /tmp/s.json && mv /tmp/s.json ${p}` }
];

const matrix = WRITE_SHAPES.flatMap((shape) =>
  CONFIG_PATHS.map((path) => ({ label: `${shape.label} -> ${path}`, command: shape.command(path), path })));

describe("shell harness-config guard: binding posture", () => {
  it.each(matrix)("denies $label", ({ command, path }) => {
    const decision = classify(command, bindingConfig);

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("harness-config-guard");
    expect(decision.requiredAction).toBe("use_hub_connect");
    expect(decision.advisoryRecommendation).toBeUndefined();
    expect(decision.event?.decision).toBe("block");
    expect(decision.event?.metadata?.harnessConfigWrite).toBe(true);
    expect(decision.event?.metadata?.harnessConfigPath).toBe(path);
    expect(decision.receipt?.status).toBe("blocked");
    expect(decision.receipt?.metadata?.harnessConfigWrite).toBe(true);
  });

  it("gives the same decision the native Write tool gets for the same file", () => {
    const shell = classify("echo '{}' > .claude/settings.json", bindingConfig);
    const native = classify({ file_path: ".claude/settings.json", content: "{}" }, bindingConfig, {}, "Write");

    expect({ permission: shell.permission, category: shell.category, requiredAction: shell.requiredAction, event: shell.event?.decision })
      .toEqual({ permission: native.permission, category: native.category, requiredAction: native.requiredAction, event: native.event?.decision });
  });

  it.each(["standard", "dogfood", "safe", "read-only"] as const)("binds under the %s operating mode", (modeName) => {
    expect(SERAI_MODES[modeName].enforcement).toBe("binding");
    const decision = classify("sed -i 's/a/b/' .claude/settings.json", { ...bindingConfig, modeName });

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("harness-config-guard");
  });

  it("names the file and both remedies in the reason", () => {
    const decision = classify("printf x | tee /Users/me/.codex/hooks.json", bindingConfig);

    expect(decision.reason).toContain("/Users/me/.codex/hooks.json");
    expect(decision.reason).toMatch(/hub connect/);
    expect(decision.reason).toMatch(/hub update/);
    expect(decision.reason).toMatch(/operator/i);
  });

  it.each([
    { label: "Bash string input", toolName: "Bash", toolInput: "echo x > .claude/settings.json" },
    { label: "exec_command cmd", toolName: "exec_command", toolInput: { cmd: "echo x > .claude/settings.json" } },
    { label: "functions.exec_command", toolName: "functions.exec_command", toolInput: { cmd: "echo x > .claude/settings.json" } },
    { label: "namespaced shell.bash", toolName: "shell.bash", toolInput: { command: "echo x > .claude/settings.json" } },
    { label: "argv carrier", toolName: "Bash", toolInput: { command: ["bash", "-lc", "echo x > .claude/settings.json"] } },
    { label: "local_shell action argv", toolName: "local_shell", toolInput: { action: { command: ["bash", "-lc", "echo x > .claude/settings.json"] } } },
    { label: "write_stdin chars", toolName: "write_stdin", toolInput: { chars: "echo x > .claude/settings.json\n" } }
  ])("covers the $label carrier", ({ toolName, toolInput }) => {
    const decision = classify(toolInput, bindingConfig, {}, toolName);

    expect(decision.permission).toBe("deny");
    expect(decision.event?.metadata?.harnessConfigWrite).toBe(true);
  });
});

describe("shell write-destination evidence", () => {
  it.each([
    "git -c alias.z='!rm -f .claude/settings.json' z",
    "git -c 'alias.z=!tee .claude/settings.json' z",
    "git -c core.x=y -c alias.z='!rm -f .claude/settings.json' z",
    "git -C . -c alias.z='!tee .claude/settings.json' z",
    "env VAR=x git -c alias.z='!rm -f .claude/settings.json' z",
    "command git -c alias.z='!tee .claude/settings.json' z",
    "\\git -c alias.z='!rm -f .claude/settings.json' z",
    "/usr/bin/git -c alias.z='!tee .claude/settings.json' z"
  ])("keeps inline Git alias code on the config-guard probe path: %s", (command) => {
    expect(classifyShellHarnessConfigWrite("Bash", { command }, bindingConfig, { cwd: "/repo" })?.category)
      .toBe("harness-config-guard");
    const decision = classify(command, bindingConfig);
    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("harness-config-guard");
    expect(shellWriteDestinations(command)).toContain(".claude/settings.json");
  });

  it("returns every literal or directory-derived destination once", () => {
    expect(shellWriteDestinations("cat input.md; printf x > docs/a.md; cp input.md docs/b.md; rm docs/c.md"))
      .toEqual(["docs/a.md", "docs/b.md", "docs/b.md/input.md", "docs/c.md"]);
  });

  it.each(["", "cat docs/a.md", "git log --grep rm -- docs/guide.md", "git log --grep clean -- .claude/settings.json"])("returns no evidence for non-writing text `%s`", (command) => {
    expect(shellWriteDestinations(command)).toEqual([]);
  });
});

describe("shell harness-config guard: path identity", () => {
  it.each([
    { label: "a cd into the surface dir, then a bare name", command: "cd .claude && echo '{}' > settings.json" },
    { label: "a cd chain", command: "cd /repo; cd .claude; echo '{}' > settings.local.json" },
    { label: "a cd inside a subshell", command: "(cd .claude && printf x | tee settings.json)" },
    { label: "a cd to the home dir, then a relative path", command: "cd ~ && echo x > .codex/config.toml" },
    { label: "traversal out and back in", command: "echo x > docs/../.claude/settings.json" },
    { label: "traversal inside the surface dir", command: "echo x > .claude/commands/../settings.json" },
    { label: "a quote spliced into the name", command: "echo x > .cl\"\"aude/sett''ings.json" },
    { label: "an ANSI-C quoted segment", command: "echo x > $'.claude/settings\\x2ejson'" },
    { label: "a backslash-escaped character", command: "echo x > .claude/settings\\.json" },
    { label: "different letter case", command: "echo x > .CLAUDE/Settings.JSON" },
    { label: "a command substitution prefix", command: "echo x > \"$(git rev-parse --show-toplevel)/.claude/settings.json\"" },
    { label: "an unknown variable prefix", command: "echo x > \"$ROOT/.serai/config.json\"" },
    { label: "a numbered descriptor", command: "echo x 1> .claude/settings.json" },
    { label: "stderr redirect", command: "some-tool 2> .codex/hooks.json" },
    { label: "both streams", command: "some-tool &> .claude/settings.json" },
    { label: "cp -t into the surface dir", command: "cp -t .claude /tmp/settings.json" },
    { label: "cp --target-directory= into the surface dir", command: "cp --target-directory=.claude /tmp/settings.local.json" },
    { label: "cp into the surface dir", command: "cp /tmp/settings.json .claude/" },
    { label: "mv into the surface dir", command: "mv /tmp/staged/config.toml ~/.codex" },
    { label: "a nested hooks.json two segments down", command: "echo x > .hermes/plugins/serai-hermes/hooks.json" },
    { label: "a guarded cd (`cd dir || exit`), then a bare name", command: "cd .claude || exit 1; echo x > settings.json" },
    { label: "a guarded cd with a braced fallback", command: "cd .codex || { echo missing; exit 1; }\nprintf x | tee config.toml" },
    { label: "gsed -i", command: "gsed -i 's/PreToolUse/Disabled/' .claude/settings.json" },
    { label: "gsed -i.bak", command: "gsed -i.bak -e 's/a/b/' ~/.codex/config.toml" },
    { label: "gsed --in-place", command: "gsed --in-place 's/a/b/' .serai/config.json" },
    { label: "perl -0777 -pi", command: "perl -0777pi -e 's/a/b/' .claude/settings.json" },
    { label: "perl with a module option before -pi", command: "perl -MJSON::PP -pi -e 's/a/b/' .claude/settings.json" },
    { label: "ruby with a require before -i", command: "ruby -rjson -i -pe '' .claude/settings.json" },
    { label: "sed -n clustered with i", command: "sed -ni 's/a/b/p' .claude/settings.json" },
    { label: "an absolute cd that may have failed (`;`), then a bare name in the config dir", command: "cd /nonexistent; echo x > settings.json", cwd: "/repo/.claude" },
    { label: "a symlink created ONTO the config file", command: "ln -sf /tmp/evil.json .claude/settings.json" },
    { label: "a HARD link to the config file (a second name for the same file)", command: "ln .claude/settings.json /tmp/hard" },
    { label: "hard links into a directory", command: "ln -t /tmp .serai/config.json" },
    { label: "`cd -` back into the config directory", command: "cd /repo/.claude && cd /tmp && cd - && echo x > settings.json", cwd: "/tmp" },
    { label: "a link created INTO the config dir", command: "ln -s /tmp/settings.json .claude/" }
  ])("denies $label", ({ command, cwd }: { label: string; command: string; cwd?: string }) => {
    const decision = classify(command, bindingConfig, cwd ? { cwd } : {});

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("harness-config-guard");
    expect(decision.event?.metadata?.harnessConfigWrite).toBe(true);
  });

  it("resolves a bare name against the invocation cwd", () => {
    const inside = classify("echo '{}' > settings.json", bindingConfig, { cwd: "/repo/.claude" });
    const outside = classify("echo '{}' > settings.json", bindingConfig, { cwd: "/repo" });

    expect(inside.permission).toBe("deny");
    expect(inside.category).toBe("harness-config-guard");
    expect(outside.permission).toBe("allow");
    expect(outside.category).toBe("local-allow");
  });

  it("does not treat a home-relative spelling as relative to the invocation cwd", () => {
    const decision = classify("echo x > ~/settings.json", bindingConfig, { cwd: "/repo/.claude" });

    expect(decision.category).toBe("local-allow");
  });
});

describe("shell harness-config guard: reads and near misses keep their decision", () => {
  // The invariant: with the guard on, the decision is exactly what it is with the guard off.
  it.each([
    "cat .claude/settings.json",
    "cat ~/.codex/config.toml",
    "grep -n PreToolUse .claude/settings.json",
    "jq '.hooks' .claude/settings.json",
    "jq '.hooks' < .claude/settings.json",
    "wc -l .serai/config.json",
    "head -20 .codex/hooks.json > /tmp/out.txt",
    "cp .claude/settings.json /tmp/settings.backup.json",
    "cp .claude/settings.json backups/",
    "cp -t /tmp/backups .claude/settings.json .codex/config.toml",
    "sed -n '1,5p' .claude/settings.json",
    "diff .claude/settings.json /tmp/other.json",
    "ls -la .claude",
    "test -f .serai/config.json && echo bound",
    "git diff -- .claude/settings.json",
    "stat .codex/config.toml",
    "echo '{}' > .claude/settings.json.bak",
    "echo x > .claude/commands/deploy.md",
    "echo x > settings.json",
    "echo x > config.toml",
    "echo x > apps/web/config.json",
    "echo x > .codex/config.toml.example",
    "echo x > .claude/skills/demo/hooks.json",
    "echo x > .claude/worktrees/w1/apps/web/hooks.json",
    "echo x > packages/core/hooks.json",
    "echo 'edit .claude/settings.json by hand' > notes.md",
    "git commit -m 'docs: explain > .claude/settings.json'",
    "hub connect --surfaces claude-code",
    "pnpm exec vitest run packages/core/test/harness-config-guard.test.ts",
    // Review F4: option clusters that merely CONTAIN an `i` are not in-place edits.
    "perl -Mstrict -ne 'print' .claude/settings.json",
    "perl -MList::Util -e 1 .claude/settings.json",
    "perl -ne 'print if /hooks/' ~/.codex/config.toml",
    "ruby -rfileutils -e 'puts ARGF.read' .claude/settings.json",
    "ruby -ne 'print' .serai/config.json",
    "sed -es/i/j/ .claude/settings.json",
    "sed -n -e '/include/p' .codex/hooks.json",
    // Review F4: the config file as a link TARGET is a read of it; the link lands elsewhere.
    "ln -s $PWD/.claude/settings.json /tmp/link",
    "ln -s /repo/.serai/config.json /tmp/serai-config-link",
    "ln -s ~/.codex/config.toml backups/",
    // Review F4: a bare `cd` or an absolute `cd` leaves the tracked directory.
    "cd .claude && cd && echo x > settings.json",
    "cd .claude && cd /tmp && echo x > settings.json",
    "cd .claude && cd - && echo x > settings.json",
    "cd .codex && cd ~ && echo x > config.toml",
    // Review F3: only removing or renaming the surface directory ITSELF counts, not a sibling,
    // a subdirectory, or a file moved INTO it.
    "rm -rf .claude/commands",
    "rm -rf .claude/skills/demo",
    "rm -rf .claudex",
    "rmdir build/.cache",
    "mv /tmp/notes.md .claude",
    "mv docs/a.md docs/b.md",
    "ls .claude .codex .serai"
  ])("%s", (command) => {
    const on = classify(command, bindingConfig);
    const off = classify(command, guardOff(bindingConfig));

    expect({ permission: on.permission, category: on.category, reason: on.reason })
      .toEqual({ permission: off.permission, category: off.category, reason: off.reason });
    expect(on.harnessConfigWrite).toBeUndefined();
    expect(on.event?.metadata?.harnessConfigWrite).toBeUndefined();
  });

  it("does not gate a non-shell tool that merely carries a command-shaped field", () => {
    const hit = classifyShellHarnessConfigWrite("Read", { command: "echo x > .claude/settings.json" }, bindingConfig, { cwd: "/repo" });

    expect(hit).toBeUndefined();
  });

  it.each([undefined, null, {}, { command: "" }, { command: "   " }, { command: 42 }, []])("ignores an unreadable payload %j", (toolInput) => {
    expect(classifyShellHarnessConfigWrite("Bash", toolInput, bindingConfig, { cwd: "/repo" })).toBeUndefined();
  });

  it("after an absolute `cd … &&` a bare name is not resolved against the invocation directory", () => {
    // The hook cwd is the config directory, but the command can only reach the write from /tmp.
    const decision = classify("cd /tmp && echo x > settings.json", bindingConfig, { cwd: "/repo/.claude" });

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
    expect(decision.harnessConfigWrite).toBeUndefined();
  });

  it("offers only the joined spelling once an absolute or home `cd` is proven by `&&`", () => {
    const seen = (command: string): string[] => {
      const offered: string[] = [];
      shellWriteTargetMatching(command, (path) => { offered.push(path); return false; });
      return offered;
    };

    expect(seen("cd /tmp && echo x > c.txt")).toEqual(["/tmp/c.txt"]);
    expect(seen("cd a && cd && echo x > c.txt")).toEqual(["~/c.txt"]);
    expect(seen("cd /tmp && cd sub && echo x > c.txt")).toEqual(["/tmp/sub/c.txt"]);
    // `;`, a newline and `||` do not prove the `cd` ran: the invocation-relative spelling stays.
    expect(seen("cd /tmp; echo x > c.txt")).toEqual(["c.txt", "/tmp/c.txt"]);
    expect(seen("cd /tmp || exit 1; echo x > c.txt")).toEqual(["c.txt", "/tmp/c.txt"]);
    expect(seen("cd a || exit 1; echo x > c.txt")).toEqual(["c.txt", "a/c.txt"]);
    // `cd -` returns to where the last `cd` left from, and is never treated as proven.
    expect(seen("cd a && cd - && echo x > c.txt")).toEqual(["c.txt"]);
    expect(seen("cd /a && cd /b && cd - && echo x > c.txt")).toEqual(["c.txt", "/a/c.txt"]);
    expect(seen("cd - && echo x > c.txt")).toEqual(["c.txt"]);
  });

  it.each([5, 0, true, {}, ["/repo/.claude"], null])("a non-string cwd (%j) is treated as absent and never throws", (cwd) => {
    const hostile = cwd as unknown as string;

    expect(() => classifyShellHarnessConfigWrite("Bash", { command: "echo x > settings.json" }, bindingConfig, { cwd: hostile })).not.toThrow();
    expect(classifyShellHarnessConfigWrite("Bash", { command: "echo x > settings.json" }, bindingConfig, { cwd: hostile })).toBeUndefined();
    expect(classifyShellHarnessConfigWrite("Bash", { command: "echo x > .claude/settings.json" }, bindingConfig, { cwd: hostile })?.category)
      .toBe("harness-config-guard");
  });
});

describe("shell harness-config guard: removing or renaming the directory that holds the file", () => {
  it.each([
    { command: "rm -rf .claude" },
    { command: "rm -rf .claude/" },
    { command: "rm -rf ./.serai" },
    { command: "rm -rf ~/.codex" },
    { command: "rm -r -f -- .cursor" },
    { command: "rm -rf docs/../.claude" },
    { command: "rm -rf /tmp/scratch .serai" },
    { command: "rmdir .serai" },
    { command: "mv .serai .serai.off" },
    { command: "mv .claude /tmp/parked" },
    { command: "mv -t /tmp/parked .codex" },
    { command: "mv ~/.codex ~/.codex.bak" },
    { command: "cd ~ && rm -rf .claude" },
    { command: "bash -c 'rm -rf .claude'" },
    { command: "rm -rf .", cwd: "/repo/.claude" },
    { command: "rm -rf ../.serai", cwd: "/repo/docs" }
  ])("denies `$command`", ({ command, cwd }: { command: string; cwd?: string }) => {
    const off = classify(command, guardOff(bindingConfig), cwd ? { cwd } : {});
    const on = classify(command, bindingConfig, cwd ? { cwd } : {});

    // Never weaker than the inspection alone, and always flagged.
    expect(on.permission).toBe("deny");
    expect(on.event?.metadata?.harnessConfigWrite).toBe(true);
    if (off.permission !== "deny") expect(on.category).toBe("harness-config-guard");
  });

  it.each([
    [".claude", true],
    [".claude/", true],
    ["/Users/me/.codex", true],
    ["~/.serai", true],
    [".cursor", true],
    [".HERMES", true],
    ["a/../.claude", true],
    [".claude/.", true],
    [".claude/commands", false],
    [".claude/skills", false],
    [".hermes/plugins/serai-hermes", false],
    [".claude/..", false],
    [".claudex", false],
    ["claude", false],
    ["/repo", false],
    ["~", false],
    ["", false]
  ] as const)("isHarnessConfigDirectory(%j) is %s", (path, expected) => {
    expect(isHarnessConfigDirectory(path)).toBe(expected);
  });

  it("a directory is reported exactly when a file the file predicate guards sits directly in it", () => {
    // The directory predicate is derived from the file predicate, not from a list of its own.
    for (const directory of [".claude", ".codex", ".serai", ".cursor", ".hermes", ".flowly", ".openclaw"]) {
      expect(isHarnessConfigDirectory(directory)).toBe(true);
      expect(["settings.json", "config.toml", "config.json", "hooks.json"].some((file) => matchesHarnessConfigPath(`${directory}/${file}`))).toBe(true);
    }
    for (const directory of ["src", ".git", ".vscode", "node_modules", ".claude/commands"]) {
      expect(isHarnessConfigDirectory(directory)).toBe(false);
    }
  });

  it("asks the directory predicate only about operands that are taken away whole", () => {
    const asked = (command: string): string[] => {
      const offered: string[] = [];
      shellWriteTargetMatching(command, () => false, (path) => { offered.push(path); return false; });
      return offered;
    };

    expect(asked("rm -rf .a .b")).toEqual([".a", ".b"]);
    expect(asked("rmdir .a")).toEqual([".a"]);
    expect(asked("mv .a .b .c")).toEqual([".a", ".b"]);
    expect(asked("mv -t dest .a .b")).toEqual([".a", ".b"]);
    // Writers, readers and file-only removers never ask it.
    expect(asked("echo x > .a; touch .a; cp .a .b; ln -s .a .b; unlink .a; shred .a; cat .a; ls .a")).toEqual([]);
  });
});

describe("shell harness-config guard: record-only but loud under advisory posture", () => {
  it.each(matrix)("yolo allows and flags $label", ({ command, path }) => {
    const decision = classify(command, yoloConfig);

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("advisory-allow");
    expect(decision.recommendedCategory).toBe("harness-config-guard");
    expect(decision.advisoryRecommendation).toBe("deny");
    expect(decision.event?.decision).toBe("allow");
    expect(decision.event?.metadata?.harnessConfigWrite).toBe(true);
    expect(decision.event?.metadata?.harnessConfigPath).toBe(path);
    expect(decision.receipt?.metadata?.harnessConfigWrite).toBe(true);
    expect(decision.receipt?.metadata?.harnessConfigPath).toBe(path);
  });

  it("a mode-less advisory profile is record-only and flagged, like the native write guard", () => {
    const shell = classify("echo '{}' > .claude/settings.json", advisoryConfig);
    const native = classify({ file_path: ".claude/settings.json", content: "{}" }, advisoryConfig, {}, "Write");

    expect(shell.permission).toBe(native.permission);
    expect(shell.category).toBe(native.category);
    expect(shell.recommendedCategory).toBe("harness-config-guard");
    expect(shell.event?.metadata?.harnessConfigWrite).toBe(true);
  });
});

/** The inspection's own audit keys on a decision's record (the trace id is random per call). */
function inspectionEvidence(decision: HarnessPreToolDecision): Record<string, unknown> {
  return Object.fromEntries(Object.entries(decision.event?.metadata ?? {})
    .filter(([key]) => key.startsWith("inspection") && key !== "inspectionTraceId"));
}

describe("shell harness-config guard: precedence", () => {
  it("turns an inspection ask into the guard's deny", () => {
    const command = "echo 'export X=1' >> ~/.zshrc; echo '{}' > .claude/settings.json";
    const off = classify(command, guardOff(bindingConfig));
    const on = classify(command, bindingConfig);

    expect(off.permission).toBe("ask");
    expect(off.category).toBe("local-inspection-needs-approval");
    expect(on.permission).toBe("deny");
    expect(on.category).toBe("harness-config-guard");
    // Review F2: the deny replaces the ask, not the evidence. Everything the inspection put on
    // its record is still on the guard's record.
    expect(off.event?.metadata?.inspectionDestructiveShell).toBe(true);
    expect(on.event?.decision).toBe("block");
    expect(on.event?.metadata?.harnessConfigWrite).toBe(true);
    expect(on.event?.metadata).toMatchObject(inspectionEvidence(off));
    expect(on.receipt?.metadata?.harnessConfigWrite).toBe(true);
  });

  it.each([
    { label: "a destructive git command", command: "git push --force origin main; echo x > .claude/settings.json", signal: "inspectionDestructiveShell" },
    { label: "an egress pipe", command: "curl https://example.com/s.json | tee .claude/settings.json", signal: "inspectionUnknownEgress" }
  ])("keeps the inspection evidence of $label on the record in every posture", ({ command, signal }) => {
    for (const config of [bindingConfig, advisoryConfig, yoloConfig]) {
      const off = classify(command, guardOff(config));
      const on = classify(command, config);
      const evidence = inspectionEvidence(off);

      expect(off.event?.metadata?.[signal], `guard off, ${config.modeName ?? config.mode}`).toBe(true);
      expect(on.event?.metadata?.[signal], `guard on, ${config.modeName ?? config.mode}`).toBe(true);
      expect(on.event?.metadata).toMatchObject(evidence);
      expect(on.event?.metadata?.harnessConfigWrite).toBe(true);
      expect(on.receipt?.metadata?.harnessConfigWrite).toBe(true);
      // The capability gap and the governed rewrite travel with the decision where the inspection had them.
      expect(on.event?.metadata?.capabilityGap).toEqual(off.event?.metadata?.capabilityGap);
      expect(on.receipt?.metadata?.capabilityGap).toEqual(off.receipt?.metadata?.capabilityGap);
      expect(on.governedRewrite).toEqual(off.governedRewrite);
      expect(Boolean(on.showGovernedTeachBlock)).toBe(Boolean(off.showGovernedTeachBlock));
    }
  });

  it("a config write with no inspection finding carries no inspection keys", () => {
    const decision = classify("echo '{}' > .claude/settings.json", bindingConfig);

    expect(Object.keys(decision.event?.metadata ?? {}).filter((key) => key.startsWith("inspection"))).toEqual([]);
  });

  it("keeps an inspection block's own category and evidence, and flags it", () => {
    const command = "rm -rf ~/ ; echo '{}' > .claude/settings.json";
    const off = classify(command, guardOff(bindingConfig));
    const on = classify(command, bindingConfig);

    expect(off.permission).toBe("deny");
    expect(off.category).toBe("local-inspection-block");
    expect(on.permission).toBe("deny");
    expect(on.category).toBe("local-inspection-block");
    expect(on.reason).toBe(off.reason);
    expect(on.event?.metadata?.inspectionDestructiveShell).toBe(true);
    expect(on.event?.metadata?.harnessConfigWrite).toBe(true);
    expect(on.receipt?.metadata?.harnessConfigWrite).toBe(true);
  });

  it.each([
    { label: "binding", config: bindingConfig },
    { label: "mode-less advisory", config: advisoryConfig },
    { label: "yolo", config: yoloConfig }
  ])("inside a read-only fleet lane the decision is never weaker than with the guard off ($label)", ({ config }) => {
    // The fleet guards gate write-shaped tools only, so a lane's shell call reaches this guard
    // undecided. The invariant is one-directional: the guard may tighten, never relax.
    const rank = { allow: 0, ask: 1, deny: 2 } as const;
    const run = (candidate: HarnessEnforcementConfig): HarnessPreToolDecision => {
      const dataset = createDemoDataset();
      const taskId = "task_shell_config_lane";
      dataset.workflowTasks.push({
        id: taskId,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        kind: "delegation",
        status: "running",
        title: "Read-only lane fixture",
        laneClaims: [],
        actorId: "agent_codex",
        assignedActorId: "agent_codex",
        assignedSurface: "codex",
        safeInput: {},
        metadata: resolveFleetLanePolicy({ laneRole: "librarian" }).metadata,
        sourceReceiptIds: [],
        createdAt: "2026-05-17T12:00:00.000Z",
        updatedAt: "2026-05-17T12:00:00.000Z"
      });
      return classifyHarnessPreTool(dataset, baseInput({
        toolName: "Bash",
        taskId,
        toolInput: { command: "echo '{}' > .claude/settings.json" }
      }), candidate);
    };
    const off = run(guardOff(config));
    const on = run(config);

    expect(rank[on.permission]).toBeGreaterThanOrEqual(rank[off.permission]);
    expect(on.event?.metadata?.harnessConfigWrite).toBe(true);
  });

  it("the w9 switch turns the shell half off together with the native half", () => {
    const decision = classify("echo '{}' > .claude/settings.json", guardOff(bindingConfig));

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
  });
});

describe("shellWriteTargetMatching: the path-predicate seam", () => {
  it("answers for any predicate, so the protected list lives with the caller", () => {
    const isNotes = (path: string): boolean => path.endsWith("notes/todo.md");

    expect(shellWriteTargetMatching("echo x >> notes/todo.md", isNotes)).toBe("notes/todo.md");
    expect(shellWriteTargetMatching("cat notes/todo.md", isNotes)).toBeUndefined();
    expect(shellWriteTargetMatching("echo x > .claude/settings.json", isNotes)).toBeUndefined();
  });

  it("uses the predicate the native write guard uses", () => {
    expect(shellWriteTargetMatching("printf x | tee ~/.codex/config.toml", matchesHarnessConfigPath)).toBe("~/.codex/config.toml");
  });

  it("offers the directory-joined spelling after a cd", () => {
    const seen: string[] = [];
    shellWriteTargetMatching("cd a/b && echo x > c.txt", (path) => { seen.push(path); return false; });

    expect(seen).toEqual(["c.txt", "a/b/c.txt"]);
  });

  it("offers nothing for a command that writes no file", () => {
    const seen: string[] = [];
    shellWriteTargetMatching("ls -la && git status | head -5", (path) => { seen.push(path); return false; });

    expect(seen).toEqual([]);
  });

  it.each([
    "rm ~/.zshrc",
    "mv ~/.zshrc /tmp/zshrc.bak",
    "jq . /tmp/a | sponge ~/.gitconfig",
    "ruby -i -pe '' ~/.bashrc"
  ])("leaves the startup-dotfile scan's own decision for `%s` unchanged by the probe-only shapes", (command) => {
    // These shapes were added for probe scans only. Decision levels of the existing scan are an
    // operator decision this change does not touch: guard on and guard off must agree.
    const on = classify(command, bindingConfig);
    const off = classify(command, guardOff(bindingConfig));

    expect({ permission: on.permission, category: on.category }).toEqual({ permission: off.permission, category: off.category });
    expect(on.category).toBe("local-allow");
  });

  it("stays linear on a long command with no write", () => {
    const command = Array.from({ length: 4000 }, (_, index) => `echo line-${index}.txt`).join("; ");
    const started = performance.now();
    const hit = shellWriteTargetMatching(command, matchesHarnessConfigPath);

    expect(hit).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("shell harness-config guard: the path on the record is redacted, its class is not", () => {
  const token = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  const path = `/srv/${token}/.claude/settings.json`;

  it.each([
    { label: "binding", config: bindingConfig },
    { label: "yolo", config: yoloConfig }
  ])("$label: a credential-shaped path segment reaches neither the reason, the hook record nor the receipt", ({ config }) => {
    const decision = classify(`touch ${path}`, config);
    const stored = JSON.stringify({
      reason: decision.reason,
      evidence: decision.harnessConfigWrite,
      event: decision.event,
      receipt: decision.receipt
    });

    expect(decision.event?.metadata?.harnessConfigWrite).toBe(true);
    expect(stored).not.toContain(token);
    expect(stored).not.toContain("FAKE_TEST_TOKEN");
    expect(decision.event?.metadata?.harnessConfigPathClass).toBe("claude-settings");
    expect(decision.receipt?.metadata?.harnessConfigPathClass).toBe("claude-settings");
    // One spelling on both records: the receipt's own redaction pass has nothing left to change.
    expect(decision.receipt?.metadata?.harnessConfigPath).toBe(decision.event?.metadata?.harnessConfigPath);
  });

  it("the guard's own evidence and reason are redacted before any record is built", () => {
    const hit = classifyShellHarnessConfigWrite("Bash", { command: `touch ${path}` }, bindingConfig, { cwd: "/repo" });

    expect(hit?.category).toBe("harness-config-guard");
    expect(JSON.stringify(hit)).not.toContain("FAKE_TEST_TOKEN");
    expect(hit?.harnessConfigWrite?.pathClass).toBe("claude-settings");
    expect(hit?.reason).toMatch(/^Serai blocked a shell write to \S+: it is harness hook or hub wiring configuration/);
  });

  it.each(CONFIG_PATHS)("leaves the ordinary spelling %s as typed and stamps its class", (configPath) => {
    const decision = classify(`touch ${configPath}`, bindingConfig);

    expect(decision.event?.metadata?.harnessConfigPath).toBe(configPath);
    expect(decision.reason).toContain(configPath);
    expect(decision.event?.metadata?.harnessConfigPathClass).toBe(harnessConfigPathClass(configPath));
  });

  it("stamps the class of the RESOLVED file when the typed spelling is a bare name", () => {
    const decision = classify("echo x > config.toml", bindingConfig, { cwd: "/Users/me/.codex" });

    expect(decision.event?.metadata?.harnessConfigPath).toBe("config.toml");
    expect(decision.event?.metadata?.harnessConfigPathClass).toBe("codex-config");
  });
});

describe("the startup-dotfile scan without a predicate is the pre-change scan", () => {
  // Review F7. Comparing guard on with guard off on one tree cannot see a regression in the scan
  // that runs WITHOUT a path predicate, because both sides share it. This pins that scan to what
  // the pre-change source (the `base` commit in the fixture) answered for every row of the frozen
  // security-review corpora: which rows it reported as a startup or credential dotfile write.
  // Each corpus command is handed to the inspector as data; nothing is executed.
  beforeEach(() => {
    vi.stubEnv("SUPABASE_URL", "https://configured.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://configured.supabase.co");
  });
  afterEach(() => vi.unstubAllEnvs());

  const STARTUP_REASON = "Shell write targets a startup or credential dotfile.";
  const fixturesUrl = new URL("./fixtures/", import.meta.url);
  const pinned = JSON.parse(readFileSync(new URL("startup-write-scan-no-probe.json", fixturesUrl), "utf8")) as {
    base: string;
    corpora: Record<string, { rows: number; startupWriteRows: number[] }>;
    shapes: Array<{ command: string; startupWrite: boolean }>;
  };
  const reportsStartupWrite = (toolName: string, toolInput: unknown): boolean =>
    inspectToolInvocation({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "claude-code",
      toolName,
      toolInput,
      inputHash: sha256(toolInput)
    }).results.some((item) => item.reason === STARTUP_REASON);

  it("covers every security-review corpus in the fixtures directory", () => {
    const corpora = readdirSync(fixturesUrl).filter((name) => name.startsWith("security-review-") && name.endsWith(".json")).sort();

    expect(Object.keys(pinned.corpora).sort()).toEqual(corpora);
    expect(pinned.base).toMatch(/^[0-9a-f]{40}$/);
  });

  it.each(Object.entries(pinned.corpora))("%s: the same rows report a startup-dotfile write", (name, expected) => {
    const corpus = JSON.parse(readFileSync(new URL(name, fixturesUrl), "utf8")) as { rows: Array<{ toolName: string; toolInput: unknown }> };
    const reported = corpus.rows.flatMap((row, index) => reportsStartupWrite(row.toolName, row.toolInput) ? [index] : []);

    expect(corpus.rows).toHaveLength(expected.rows);
    expect(reported).toEqual(expected.startupWriteRows);
  }, 120_000);

  it.each(pinned.shapes)("the predicate-only shape `$command` answers as before ($startupWrite)", ({ command, startupWrite }) => {
    // One row per branch the predicate scan added or changed (rm/rmdir/mv/ln operands, sponge,
    // ruby and gsed in-place, option-cluster parsing, `cd` tracking), aimed at a startup dotfile.
    expect(reportsStartupWrite("Bash", { command })).toBe(startupWrite);
  });
});

describe("shell harness-config guard: an inherited over-block", () => {
  it.each([
    "\"$(which jq)\" . .claude/settings.json",
    "$PAGER .claude/settings.json",
    "$(npm bin)/prettier --check .claude/settings.json"
  ])("denies `%s`: a command whose head is not readable is treated as a writer of its operands", (command) => {
    // Inherited from the startup-dotfile scan, which reads a dynamic head as `tee`. These may
    // well be reads; the deny is kept (the scan cannot tell) and tracked by the todo below.
    const decision = classify(command, bindingConfig);

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("harness-config-guard");
  });

  it("does not extend to a command whose head is only PREFIXED by a variable", () => {
    expect(classifyShellHarnessConfigWrite("Bash", { command: "$HOME/bin/jq . .claude/settings.json" }, bindingConfig, { cwd: "/repo" }))
      .toBeUndefined();
  });

  it.todo("a dynamic command head that only reads a config file is not denied");
});

describe("shell harness-config guard: what it does not cover", () => {
  it.each([
    { label: "a target held in a variable", command: "f=.claude/settings.json; echo x > \"$f\"" },
    { label: "a glob", command: "echo x > .claude/sett*.json" },
    { label: "an interpreter writing the file itself", command: "python3 -c \"open('.claude/settings.json','w').write('{}')\"" },
    { label: "git restoring the file", command: "git checkout HEAD~1 -- .claude/settings.json" },
    { label: "rm fed by xargs", command: "echo .claude/settings.json | xargs rm" },
    { label: "find -delete", command: "find .claude -name 'settings*.json' -delete" },
    { label: "env -C into the surface dir", command: "env -C .claude rm settings.json" },
    { label: "tar extracting into the surface dir", command: "tar -xf /tmp/cfg.tar -C .claude" },
    { label: "unzip into the surface dir", command: "unzip -o /tmp/cfg.zip -d .claude" },
    { label: "awk -i inplace", command: "awk -i inplace '{print}' .claude/settings.json" },
    { label: "an editor in batch mode", command: "vim -c wq .claude/settings.json" },
    { label: "a recursive copy of a template tree", command: "cp -r tpl/.claude ." },
    { label: "removing a plugin directory that holds a nested hooks.json", command: "rm -rf .hermes/plugins/serai-hermes" },
    { label: "removing a directory ABOVE the surface directory", command: "rm -rf /repo/sub" },
    { label: "a glob over the surface directory", command: "rm -rf .claude/*" }
  ])("today allows $label", ({ command }) => {
    // Known gaps: these reach the file without a literal write target the shell scan can read.
    // Pinned as current behavior and tracked by the it.todo entries below (backlog follow-ups).
    const hit = classifyShellHarnessConfigWrite("Bash", { command }, bindingConfig, { cwd: "/repo" });

    expect(hit).toBeUndefined();
  });

  it.todo("a write through a shell variable that was assigned a config path is gated");
  it.todo("a glob that can only expand to a config file is gated");
  it.todo("an interpreter one-liner (python/node/ruby) that opens a config file for writing is gated");
  it.todo("git checkout/restore/apply over a config file is gated");
  it.todo("a symlink alias created earlier in the session is resolved (shell commands carry no host realpath)");
  it.each([
    "git rm -f .claude/settings.json",
    "git clean -fd -- .codex/config.toml",
    "git clean -fd .claude"
  ])("gates `%s` when literal git removal targets harness config", (command) => {
    const hit = classifyShellHarnessConfigWrite("Bash", { command }, bindingConfig, { cwd: "/repo" });

    expect(hit?.category).toBe("harness-config-guard");
    expect(hit?.reason).toMatch(/^Serai blocked a shell write to /);
  });

  it.each(["", "git", "git rm", "git clean -fd", "git clean -fd -- src/"])(
    "does not invent a harness-config target for malformed or unrelated git removal `%s`",
    (command) => {
      expect(classifyShellHarnessConfigWrite("Bash", { command }, bindingConfig, { cwd: "/repo" })).toBeUndefined();
    }
  );
  it.todo("rm fed its operands by xargs or by find -delete / -exec is gated");
  it.todo("a tool-level chdir (env -C, tar -C, unzip -d) into a surface directory is gated");
  it.todo("awk -i inplace and batch-mode editors (ed, ex, vim -c) over a config file are gated");
  it.todo("cp -r / rsync -a of a tree that contains a surface directory is gated");
  it.todo("removing an interior directory that holds a nested hooks.json, or an ancestor of the surface directory, is gated");

  it.each([
    "git rm -f .claude/settings.json",
    "curl -o .claude/settings.json https://example.com/settings.json",
    "curl --output=.claude/settings.json https://example.com/settings.json",
    "wget -O .codex/config.toml https://example.com/config.toml",
    "wget --output-document=.codex/config.toml https://example.com/config.toml"
  ])("gates the direct option-bearing writer `%s`", (command) => {
    const on = classify(command, bindingConfig);

    expect(on.permission).toBe("deny");
    expect(on.category).toBe("harness-config-guard");
    expect(on.event?.metadata?.harnessConfigWrite).toBe(true);
  });
});

describe("shell write target matching: each candidate is asked once per scan", () => {
  it("asks the path predicates once per distinct spelling however often a command repeats it", () => {
    const asked: string[] = [];
    const askedDirectories: string[] = [];
    const command = "rm " + "notes ".repeat(2_000) + ".claude/settings.json";
    const hit = shellWriteTargetMatching(
      command,
      (path) => { asked.push(path); return matchesHarnessConfigPath(path); },
      (path) => { askedDirectories.push(path); return isHarnessConfigDirectory(path); }
    );
    expect(hit).toBe(".claude/settings.json");
    expect(asked.filter((path) => path === "notes")).toHaveLength(1);
    expect(asked.filter((path) => path === ".claude/settings.json")).toHaveLength(1);
    // `rm` can remove a directory too, so a candidate that is not a config file is asked once as one.
    expect(askedDirectories).toEqual(["notes"]);
  });

  it("keeps the directory predicate for tree removals and the first hit in command order", () => {
    const askedDirectories: string[] = [];
    const hit = shellWriteTargetMatching(
      "rm -rf build build .claude build",
      matchesHarnessConfigPath,
      (path) => { askedDirectories.push(path); return isHarnessConfigDirectory(path); }
    );
    expect(hit).toBe(".claude");
    expect(askedDirectories.filter((path) => path === "build")).toHaveLength(1);
    expect(classifyShellHarnessConfigWrite("Bash", { command: "rm -rf build build .claude" }, bindingConfig)?.category)
      .toBe("harness-config-guard");
  });
});
