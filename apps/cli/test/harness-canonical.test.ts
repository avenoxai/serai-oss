import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CANONICAL_HOOKS, HOOK_SURFACES, normalizeHookCommand, stableHookShape } from "../src/harness-canonical.js";
import { ensureClaudeSettings, ensureCodexConfig } from "../src/connect-config.js";
import { buildCanonicalSet, diffSurface } from "../src/harness-manifest.js";
import { reconcileHarness, stampBaseline } from "../src/harness-reconcile.js";
import { loadInstalled, writeInstalled } from "../src/harness-state.js";
import { HOOK_EVENT_BUDGETS, type HookBudgetEvent } from "../src/hook-budgets.js";
import type { OnboardSurface } from "../src/onboard.js";

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), "serai-canonical-"));
}

describe("normalizeHookCommand", () => {
  const needle = "session-start --surface claude-code --harness";
  it.each([
    ["PATH install", `hub ${needle}`],
    ["dev tsx", `/repo/node_modules/.bin/tsx /repo/apps/cli/src/index.ts ${needle}`],
    ["built node", `/usr/bin/node /repo/apps/cli/dist/index.js ${needle}`],
    ["already bare", needle]
  ])("strips the %s prefix to the stable needle", (_label, raw) => {
    expect(normalizeHookCommand(raw)).toBe(needle);
  });

  it("returns trimmed input when no serai hook subcommand is present", () => {
    expect(normalizeHookCommand("  some-other-command --flag ")).toBe("some-other-command --flag");
  });

  it("non-string input yields empty string", () => {
    expect(normalizeHookCommand(undefined)).toBe("");
    expect(normalizeHookCommand(42)).toBe("");
  });
});

describe("stableHookShape", () => {
  it("is identical across invocation prefixes (a prefix difference is NOT drift)", () => {
    const a = stableHookShape({ event: "Stop", matcher: null, command: "hub hook-stop --surface codex --harness" });
    const b = stableHookShape({ event: "Stop", matcher: null, command: "/x/tsx /y/index.ts hook-stop --surface codex --harness" });
    expect(a).toBe(b);
  });

  it("changes when the flag flips (--json -> --harness IS drift)", () => {
    const harness = stableHookShape({ event: "Stop", matcher: null, command: "hook-stop --surface codex --harness" });
    const json = stableHookShape({ event: "Stop", matcher: null, command: "hook-stop --surface codex --json" });
    expect(harness).not.toBe(json);
  });

  it("changes when the matcher changes", () => {
    const a = stableHookShape({ event: "PreToolUse", matcher: "Bash", command: "hook-pretool --surface codex --harness" });
    const b = stableHookShape({ event: "PreToolUse", matcher: ".*", command: "hook-pretool --surface codex --harness" });
    expect(a).not.toBe(b);
  });

  // HUBREV-P4: a timeout is drift when present, and invisible when absent — so an entry written
  // before timeouts existed still hashes exactly as the old CLI recorded it.
  it("changes when the timeout changes", () => {
    const ten = stableHookShape({ event: "UserPromptSubmit", command: "hook-prompt --surface claude-code --harness", timeout: 10 });
    const thirty = stableHookShape({ event: "UserPromptSubmit", command: "hook-prompt --surface claude-code --harness", timeout: 30 });
    expect(ten).not.toBe(thirty);
  });

  it.each([undefined, null, "10", Number.NaN, Number.POSITIVE_INFINITY])(
    "an absent or non-numeric timeout (%j) hashes exactly like the pre-timeout shape",
    (timeout) => {
      const legacy = JSON.stringify({ event: "Stop", matcher: null, command: "hook-stop --surface claude-code --harness" });
      expect(stableHookShape({ event: "Stop", matcher: null, command: "hub hook-stop --surface claude-code --harness", timeout })).toBe(legacy);
    }
  );
});

describe("per-event hook timeouts (HUBREV-P4)", () => {
  it("every claude-code canonical hook carries its event's host timeout from the budget table", () => {
    for (const hook of CANONICAL_HOOKS["claude-code"] ?? []) {
      expect(hook.timeoutSec, hook.event).toBe(HOOK_EVENT_BUDGETS[hook.event as HookBudgetEvent].harnessTimeoutSec);
    }
  });

  it("no codex canonical hook carries a timeout (it would change every Codex trust hash)", () => {
    for (const hook of CANONICAL_HOOKS.codex ?? []) expect(hook.timeoutSec, hook.event).toBeUndefined();
  });

  it("caps the prompt-blocking UserPromptSubmit hook well under Claude's implicit 30 s default", () => {
    const prompt = CANONICAL_HOOKS["claude-code"]?.find((hook) => hook.event === "UserPromptSubmit");
    expect(prompt?.timeoutSec).toBeLessThan(30);
  });
});

// The load-bearing parity guarantee: what the installer writes must normalize to
// exactly the canonical map. If someone edits a hook in connect-config.ts without
// updating harness-canonical.ts (or vice-versa), this fails — so the installer and
// the drift detector can never silently disagree.
describe("installer ↔ canonical-map parity", () => {
  let homeDir: string;
  const priorInvocation = process.env.SERAI_HUB_INVOCATION;
  beforeEach(() => {
    homeDir = makeTempHome();
    process.env.SERAI_HUB_INVOCATION = "hub";
  });
  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
    if (priorInvocation === undefined) delete process.env.SERAI_HUB_INVOCATION;
    else process.env.SERAI_HUB_INVOCATION = priorInvocation;
  });

  function readWrittenHooks(surface: OnboardSurface): Record<string, unknown> {
    if (surface === "claude-code") {
      ensureClaudeSettings(homeDir);
      const raw = JSON.parse(readFileSync(join(homeDir, ".claude", "settings.json"), "utf8")) as Record<string, unknown>;
      return raw.hooks as Record<string, unknown>;
    }
    ensureCodexConfig(homeDir);
    const raw = JSON.parse(readFileSync(join(homeDir, ".codex", "hooks.json"), "utf8")) as Record<string, unknown>;
    return raw.hooks as Record<string, unknown>;
  }

  function findCommand(entries: unknown, sub: string, surface: string): { matcher: string | null; command: string; timeout?: unknown } | null {
    if (!Array.isArray(entries)) return null;
    for (const entry of entries) {
      const matcher = (entry as Record<string, unknown>)?.matcher;
      const hooks = (entry as Record<string, unknown>)?.hooks;
      if (!Array.isArray(hooks)) continue;
      for (const hook of hooks) {
        const command = (hook as Record<string, unknown>)?.command;
        if (typeof command === "string" && normalizeHookCommand(command).startsWith(`${sub} `) && command.includes(`--surface ${surface}`)) {
          return { matcher: typeof matcher === "string" ? matcher : null, command, timeout: (hook as Record<string, unknown>)?.timeout };
        }
      }
    }
    return null;
  }

  for (const surface of HOOK_SURFACES) {
    it(`every canonical ${surface} hook is written with a matching matcher + normalized command`, () => {
      const written = readWrittenHooks(surface);
      for (const hook of CANONICAL_HOOKS[surface] ?? []) {
        const sub = hook.command.split(" ")[0] ?? "";
        const found = findCommand(written[hook.event], sub, surface);
        expect(found, `installer must write a ${surface} ${hook.event} hook`).not.toBeNull();
        expect(normalizeHookCommand(found!.command)).toBe(hook.command);
        expect(found!.matcher).toBe(hook.matcher ?? null);
        // The written `timeout` is part of the parity contract: absent exactly where canonical
        // carries none (Codex), equal to the budget-table value everywhere else.
        expect(found!.timeout, `${surface} ${hook.event} timeout`).toBe(hook.timeoutSec);
      }
    });

    it(`the installer's ${surface} hook events exactly match the canonical map (no new event invisible to the manifest)`, () => {
      const written = readWrittenHooks(surface);
      const canonicalEvents = [...(CANONICAL_HOOKS[surface] ?? []).map((h) => h.event)].sort();
      // A fresh temp home has only serai-written hook events, so set-equality both
      // ways catches an installer event missing from the map AND a map event the
      // installer stopped writing.
      expect(Object.keys(written).sort()).toEqual(canonicalEvents);
    });
  }
});

// HUBREV-P4 rollout: a home wired by a pre-timeout CLI must upgrade through the ordinary
// auto-heal path. Its hook entries carry no `timeout`, and its install record holds hashes of the
// timeout-less shape — exactly what the old CLI wrote. Those hooks must read `stale` (auto-healable),
// never `locally-modified` (which would park them behind an adoption decision and re-nag forever).
describe("pre-timeout installs upgrade by auto-heal", () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  let homeDir: string;
  let projectRoot: string;
  const priorInvocation = process.env.SERAI_HUB_INVOCATION;
  beforeEach(() => {
    homeDir = makeTempHome();
    projectRoot = makeTempHome();
    process.env.SERAI_HUB_INVOCATION = "hub";
  });
  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
    if (priorInvocation === undefined) delete process.env.SERAI_HUB_INVOCATION;
    else process.env.SERAI_HUB_INVOCATION = priorInvocation;
  });

  function sha256(value: string): string {
    return createHash("sha256").update(value).digest("hex");
  }

  function wireLegacyClaudeHooks(): void {
    ensureClaudeSettings(homeDir);
    stampBaseline({ homeDir, repoRoot, projectRoot, surfaces: ["claude-code"], nowMs: Date.parse("2026-09-01T00:00:00.000Z") });
    const settingsPath = join(homeDir, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>> };
    for (const entries of Object.values(settings.hooks)) {
      for (const entry of entries) for (const handler of entry.hooks) delete handler.timeout;
    }
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    // The install record an old CLI kept: each hook's hash over the literal pre-timeout shape
    // (spelled out here, NOT via stableHookShape, so this pins the old bytes independently).
    const installed = loadInstalled(homeDir)!;
    for (const hook of CANONICAL_HOOKS["claude-code"] ?? []) {
      const id = `claude-code:hook:${hook.event}`;
      const record = installed.perSurface["claude-code"]?.[id];
      expect(record, id).toBeDefined();
      record!.installedHash = sha256(JSON.stringify({ event: hook.event, matcher: hook.matcher ?? null, command: hook.command }));
    }
    writeInstalled(homeDir, installed);
  }

  it("classifies every legacy claude-code hook as stale, not locally-modified", () => {
    wireLegacyClaudeHooks();
    const diffs = diffSurface(homeDir, projectRoot, "claude-code", buildCanonicalSet(repoRoot), loadInstalled(homeDir))
      .filter((diff) => diff.class === "hook");
    expect(diffs.map((diff) => diff.label).sort()).toEqual((CANONICAL_HOOKS["claude-code"] ?? []).map((hook) => `hook:${hook.event}`).sort());
    for (const diff of diffs) expect(diff.status, diff.id).toBe("stale");
  });

  it("auto-heal rewrites them with the canonical timeouts and then reads current", () => {
    wireLegacyClaudeHooks();
    reconcileHarness({ homeDir, repoRoot, projectRoot, surfaces: ["claude-code"], auto: true, nowMs: Date.parse("2026-09-24T00:00:00.000Z"), rand: "p4" });
    const settings = JSON.parse(readFileSync(join(homeDir, ".claude", "settings.json"), "utf8")) as { hooks: Record<string, Array<{ hooks: Array<{ command?: string; timeout?: number }> }>> };
    for (const hook of CANONICAL_HOOKS["claude-code"] ?? []) {
      const handlers = settings.hooks[hook.event]!.flatMap((entry) => entry.hooks).filter((handler) => normalizeHookCommand(handler.command) === hook.command);
      expect(handlers, hook.event).toHaveLength(1);
      expect(handlers[0]!.timeout, hook.event).toBe(hook.timeoutSec);
    }
    const after = diffSurface(homeDir, projectRoot, "claude-code", buildCanonicalSet(repoRoot), loadInstalled(homeDir))
      .filter((diff) => diff.class === "hook");
    for (const diff of after) expect(diff.status, diff.id).toBe("up-to-date");
  });
});
