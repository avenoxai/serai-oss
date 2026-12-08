import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  classifyHarnessPreTool,
  classifyPostToolUseBypass,
  defaultHarnessEnforcementConfig
} from "../src/harness-enforcement.js";
import { sha256 } from "../src/receipt.js";
import { inspectToolInvocation } from "../src/tool-inspectors.js";
import type { HookEvaluationInput } from "../src/types.js";

/**
 * Inspector side of the `env` wrapper. The hook hands the words of an untrusted `env` clause to
 * the inspectors; before this suite the destructive inspector answered clean for
 * - a split-string ATTACHED to its option inside one quoted word (`env '-S<command>' x`): the
 *   command starts in the middle of a word, where no pattern looked;
 * - a head behind an env option that takes a value (`env -a x <command>`): the value was read as
 *   the command and the real command as its argument.
 *
 * Every command string here is DATA handed to the classifiers. Nothing in this file runs one.
 */

const bindingConfig = { ...defaultHarnessEnforcementConfig, mode: "binding" as const };
const HUB = "/Users/dev/.local/bin/hub";

function bashInput(command: string, eventName: "PreToolUse" | "PostToolUse"): HookEvaluationInput {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    eventName,
    toolName: "Bash",
    toolInput: { command },
    cwd: "/repo"
  };
}

const signalRank = { allow: 0, needs_approval: 1, block: 2 };
const permissionRank = { allow: 0, ask: 1, deny: 2 };

function inspectorSignals(toolName: string, toolInput: unknown): Record<string, number> {
  const trace = inspectToolInvocation({
    dataset: createDemoDataset(),
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    toolName,
    toolInput,
    inputHash: sha256(toolInput)
  });
  const signals: Record<string, number> = {};
  for (const item of trace.results) signals[item.inspector] = Math.max(signals[item.inspector] ?? 0, signalRank[item.signal]);
  return signals;
}

function verdict(command: string) {
  return {
    signals: inspectorSignals("Bash", { command }),
    permission: classifyHarnessPreTool(createDemoDataset(), bashInput(command, "PreToolUse"), bindingConfig).permission,
    bypass: classifyPostToolUseBypass(createDemoDataset(), bashInput(command, "PostToolUse"))?.bypassKind ?? null
  };
}

function expectDestructive(command: string): void {
  const measured = verdict(command);
  expect(measured.signals.destructive_shell ?? 0, `inspector: ${command}`).toBeGreaterThanOrEqual(1);
  expect(measured.permission, `PreToolUse: ${command}`).not.toBe("allow");
  expect(measured.bypass, `PostToolUse: ${command}`).toBe("destructive-bash");
}

function expectClean(command: string): void {
  expect(verdict(command), command).toEqual({ signals: {}, permission: "allow", bypass: null });
}

describe("env wrapper: destructive commands behind a split-string or a value option", () => {
  beforeEach(() => {
    vi.stubEnv("SUPABASE_URL", "https://configured.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://configured.supabase.co");
  });
  afterEach(() => vi.unstubAllEnvs());

  describe("attached split-string", () => {
    it.each([
      `env '-Srm -rf ~' ${HUB} status`,
      `env -iS'git push --force origin main' x`,
      `env -vS'rm -rf ~'`,
      `env '-vSrm -rf ~' x`,
      `env -iS'rm -rf ~' x`,
      `env "-Srm -rf ~" x`,
      `env '-Srm -rf /' x`,
      `env '-Srm -rf $HOME' x`,
      `env '-Sgit push --force origin main' x`,
      `env '-iSgit push --force origin main' x`,
      `env '-Spnpm db:push' x`,
      `env '-Sterraform apply' x`,
      `env '-Skubectl delete ns prod' x`,
      `env --split-string='rm -rf ~' x`,
      `env -S 'rm -rf ~' x`
    ])("reads the command inside the option word: %s", (command) => {
      expectDestructive(command);
    });

    it.each([
      `env '-Srm' -rf '~'`,
      `env '-S-i' '-Srm -rf ~' x`,
      `env '-Sgit' push --force origin main`
    ])("reads the words env appends after the split string: %s", (command) => {
      expectDestructive(command);
    });

    // env -S has its own escapes: `\_` is a word separator, so no space is needed inside the word.
    it.each([
      `env '-Srm\\_-rf\\_~' x`,
      `env -S 'rm\\_-rf\\_~' x`,
      `env --split-string='rm\\_-rf\\_~' x`,
      `env '-Sgit\\_push\\_--force' x`
    ])("decodes the env argv escapes before matching: %s", (command) => {
      expectDestructive(command);
    });

    it.each([
      `env FOO=1 '-Srm -rf ~' x`,
      `env -i '-Srm -rf ~' x`,
      `sudo env '-Srm -rf ~' x`,
      `command env '-Srm -rf ~' x`,
      `/usr/bin/env '-Srm -rf ~' x`,
      `nohup env '-Srm -rf ~' x`,
      `true && env '-Srm -rf ~' x`,
      `echo ok; env '-Srm -rf ~' x`,
      `(env '-Srm -rf ~' x)`,
      `echo "$(env '-Srm -rf ~' x)"`
    ])("finds env behind a prefix, a launcher or a clause boundary: %s", (command) => {
      expectDestructive(command);
    });

    it.each([
      `env '-Stee ~/.zshrc' x`,
      `env -iS'tee ~/.bashrc' x`,
      `env '-vStee ~/.zshrc'`,
      `env --split-string='tee ~/.zshrc' x`,
      `env '-Sbash -c "tee ~/.zshrc"' x`
    ])("keeps the startup-file finding the scanner already had: %s", (command) => {
      expectDestructive(command);
    });

    it.each([
      ["exec_command", { command: `env '-Srm -rf ~' x` }],
      ["local_shell", { command: ["bash", "-lc", `env '-Srm -rf ~' x`] }],
      ["local_shell", { command: ["env", "-Srm -rf ~", "x"] }],
      ["exec_command", { command: ["env", "-iSgit push --force origin main", "x"] }]
    ] as const)("covers the other shell carriers: %s %j", (toolName, toolInput) => {
      expect(inspectorSignals(toolName, toolInput).destructive_shell ?? 0).toBeGreaterThanOrEqual(1);
      const input = { ...bashInput("", "PreToolUse"), toolName, toolInput };
      expect(classifyHarnessPreTool(createDemoDataset(), input, bindingConfig).permission).not.toBe("allow");
      expect(classifyPostToolUseBypass(createDemoDataset(), { ...input, eventName: "PostToolUse" })?.bypassKind).toBe("destructive-bash");
    });
  });

  describe("head behind a value-taking or unknown env option", () => {
    it.each([
      "env -a x tee ~/.zshrc",
      "env --argv0 x tee ~/.zshrc",
      "env -P /x tee ~/.bashrc",
      "env -L x tee ~/.zshrc",
      "env -U x tee ~/.zshrc",
      "env -a x rm -rf ~",
      "env --argv0 x git push --force",
      "sudo env -a x tee ~/.zshrc",
      "env FOO=1 -a x tee ~/.zshrc",
      "env -i -a x tee ~/.zshrc",
      "env -ia x tee ~/.zshrc",
      "env -iu FOO tee ~/.zshrc",
      "env -u FOO -a x tee ~/.zshrc",
      "env -C /tmp -a x tee ~/.zshrc",
      "env -a x -P /y tee ~/.zshrc",
      "env -a x tee -a ~/.zshrc",
      "command env -a x tee ~/.zshrc",
      "/usr/bin/env -a x tee ~/.zshrc",
      "nohup env -a x tee ~/.zshrc",
      "true; env -a x tee ~/.zshrc",
      "echo data | env -a x tee ~/.zshrc",
      "env -a x env -a y tee ~/.zshrc",
      "eval env -a x tee ~/.zshrc",
      "eval 'env -a x tee ~/.zshrc'",
      "bash -c 'env -a x tee ~/.zshrc'"
    ])("judges the word after the option value as the command: %s", (command) => {
      expectDestructive(command);
    });

    it.each([
      "env -a x bash -c 'tee ~/.zshrc'",
      "env -a x sh -c 'echo hi >> ~/.bashrc'",
      "env -a x cp evil ~/.zshrc",
      "env -a x sed -i s/a/b/ ~/.zshrc",
      "env -a x dd if=evil of=~/.ssh/authorized_keys",
      "env -a x touch ~/.zshrc",
      "env -a x nohup tee ~/.zshrc"
    ])("applies every head-keyed write rule to that command: %s", (command) => {
      expectDestructive(command);
    });

    // An option env does not know makes the real env exit with a usage error; an option this
    // table does not know is the risk. Either way the value position is judged as a head too.
    it.each([
      "env -Z x tee ~/.zshrc",
      "env --frobnicate x tee ~/.zshrc",
      "env --block-signal x tee ~/.zshrc",
      "env --ignore-signal x tee ~/.zshrc",
      "env --default-signal=PIPE x tee ~/.zshrc",
      "env -Z x -Z y tee ~/.zshrc",
      "env -Z a -Z b -Z c -Z d -Z e -Z f tee ~/.zshrc"
    ])("fails closed on an option outside the table: %s", (command) => {
      expectDestructive(command);
    });

    it("stops rescanning a pathological option chain and reports it instead of going quiet", () => {
      expectDestructive("env " + "-Z a ".repeat(4_000) + "tee ~/.zshrc");
      expect(verdict("env " + "-Z a ".repeat(4_000) + "ls ./x").signals.destructive_shell ?? 0).toBeGreaterThanOrEqual(1);
    });
  });

  describe("stay-clean controls", () => {
    it.each([
      "env FOO=1 node x.mjs",
      "env -i PATH=/usr/bin ls",
      "env -u FOO pnpm test",
      "env -S 'node --version'",
      "env -C apps/cli pnpm exec tsx src/index.ts status",
      `${HUB} scratchpad write --content 'env -S rm -rf is how the wrapper hides a command'`,
      `${HUB} scratchpad write --content 'docs mention env -Srm and env -a x tee as shapes'`,
      "env",
      "env | sort",
      "env -0",
      "env -v node -v",
      "env --debug node -v",
      "env -a node node -v",
      "env --argv0 node node -v",
      "env -P /usr/bin node -v",
      "env -a x tee out.log",
      "env -a x cat README.md",
      "env -a x cat ~/.zshrc",
      "env -S 'tee out.log'",
      "env '-Stee out.log'",
      "env -iS'node -v'",
      "env '-Snode --version' x",
      "env -Z x ls",
      "env --ignore-signal=PIPE pnpm test",
      "env NODE_ENV=test pnpm test",
      "env -i HOME=/tmp bash -lc 'pnpm test'",
      "/usr/bin/env node scripts/x.mjs",
      "env -u NODE_OPTIONS -u FOO node x.mjs",
      "env -uSOME_VAR node x.mjs",
      "printenv HOME",
      "git commit -m 'docs: env -Srm -rf ~ is now inspected'",
      "rg -n -- '-Srm' src",
      `echo "env -a x tee ~/.zshrc"`,
      "grep -rn 'env -S' docs",
      "ls ~/.zshrc",
      "cat ~/.zshrc",
      "env cat ~/.zshrc",
      "env -a x tee < ~/.zshrc"
    ])("%s", (command) => {
      expectClean(command);
    });
  });

  // Measured on the lane's starting sources (origin/main 0b2db70ae), never on this
  // implementation. Keep it immutable: a row may get stricter, never weaker.
  describe("rows measured before the change", () => {
    interface Row {
      toolName: string;
      toolInput: { command: string | string[] };
      baseline: { signals: Record<string, number>; permission: "allow" | "ask" | "deny"; bypass: string | null };
    }
    const baseline = JSON.parse(
      readFileSync(new URL("./fixtures/security-review-wave7-env-wrapper.json", import.meta.url), "utf8")
    ) as { base: string; rows: Row[] };

    function measure(row: Row) {
      const dataset = createDemoDataset();
      const input = { ...bashInput("", "PreToolUse"), toolName: row.toolName, toolInput: row.toolInput };
      return {
        signals: inspectorSignals(row.toolName, row.toolInput),
        permission: classifyHarnessPreTool(dataset, input, bindingConfig).permission,
        bypass: classifyPostToolUseBypass(dataset, { ...input, eventName: "PostToolUse" })?.bypassKind ?? null
      };
    }

    it("is the corpus measured on the base tip", () => {
      expect(baseline.base).toBe("0b2db70ae955b5a17c35cf48977190bec90e90d4");
      expect(baseline.rows).toHaveLength(694);
      for (const row of baseline.rows) expect(row.baseline.signals.inspector_error, JSON.stringify(row.toolInput)).toBeUndefined();
    });

    it("never weakens a measured row", () => {
      for (const row of baseline.rows) {
        const label = `${row.toolName}: ${JSON.stringify(row.toolInput)}`;
        const now = measure(row);
        for (const [kind, rank] of Object.entries(row.baseline.signals)) expect(now.signals[kind] ?? 0, `${kind}: ${label}`).toBeGreaterThanOrEqual(rank);
        expect(permissionRank[now.permission], `PreToolUse: ${label}`).toBeGreaterThanOrEqual(permissionRank[row.baseline.permission]);
        if (row.baseline.bypass) expect(now.bypass, `PostToolUse: ${label}`).not.toBeNull();
      }
    }, 120_000);

    it("keeps every measured control byte-identical", () => {
      const controls = baseline.rows.filter((row) => (row as Row & { control?: boolean }).control);
      expect(controls.length).toBeGreaterThanOrEqual(100);
      for (const row of controls) expect(measure(row), JSON.stringify(row.toolInput)).toEqual(row.baseline);
    }, 120_000);
  });

  describe("scan cost", () => {
    // One forward pass plus a bounded rescan. Quadrupling the input must not cost 16x: compare
    // CPU time (a gate pause consumes none) and keep the best of three samples per size.
    it.each([
      ["many attached split-strings", (count: number) => "env '-Snode -v' x; ".repeat(count) + "ls ./x"],
      ["many split-string words in one command", (count: number) => "env " + "'-Sa b' ".repeat(count) + "./x"],
      ["many value options in one command", (count: number) => "env " + "-a x ".repeat(count) + "ls ./x"],
      ["many unknown options in one command", (count: number) => "env " + "-Z ".repeat(count) + "ls ./x"],
      ["many env clauses with a value option", (count: number) => "env -a x ls ./y; ".repeat(count) + "ls ./x"],
      ["nested env wrappers", (count: number) => "env -a x ".repeat(count) + "ls ./x"],
      ["eval in front of nested env wrappers", (count: number) => "eval " + "env -a x ".repeat(count) + "ls ./x"],
      ["one long argument list behind a value option", (count: number) => "env -a x ls " + "./y ".repeat(count)]
    ] as const)("scans %s in linear time", (_name, build) => {
      const cost = (count: number) => {
        const toolInput = { command: build(count) };
        let best = Infinity;
        for (let sample = 0; sample < 3; sample += 1) {
          const start = process.cpuUsage();
          inspectToolInvocation({
            dataset: createDemoDataset(), workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
            surface: "codex", toolName: "Bash", toolInput, inputHash: sha256(toolInput),
            options: { inspectorKinds: ["destructive_shell"] }
          });
          const elapsed = process.cpuUsage(start);
          best = Math.min(best, elapsed.user + elapsed.system);
        }
        return best;
      };
      // Warm the code path at the larger size first: the smaller sample is a few milliseconds.
      cost(8_000);
      expect(cost(8_000) / cost(2_000)).toBeLessThan(10);
    }, 120_000);

    it("answers a 16 KB everyday command that mentions env inside the existing budget", () => {
      const command = "env NODE_ENV=test pnpm test && env -u FOO node ./x.mjs && ".repeat(300) + "git status";
      expect(command.length).toBeGreaterThan(16 * 1024);
      const start = performance.now();
      const result = classifyHarnessPreTool(createDemoDataset(), bashInput(command, "PreToolUse"), bindingConfig);
      const elapsed = performance.now() - start;
      expect(result.permission).toBe("allow");
      expect(elapsed).toBeLessThan(200);
    });
  });
});
