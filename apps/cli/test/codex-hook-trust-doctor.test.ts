import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { HOOK_TRUST_CHECK_NAMES, inspectWiring, isAdvisoryWiringCheck } from "../src/wire.js";

const fixtures: string[] = [];

const CODEX_EVENTS = [
  ["SessionStart", "session_start", "session-start"],
  ["UserPromptSubmit", "user_prompt_submit", "hook-prompt"],
  ["PreToolUse", "pre_tool_use", "hook-pretool"],
  ["PermissionRequest", "permission_request", "hook-permission-request"],
  ["PostToolUse", "post_tool_use", "hook-posttool"],
  ["Stop", "stop", "hook-stop"],
  ["SessionEnd", "session_end", "hook-session-end"],
  ["PreCompact", "pre_compact", "hook-precompact"],
  ["PostCompact", "post_compact", "hook-postcompact"],
  ["SubagentStart", "subagent_start", "hook-subagent-start"],
  ["SubagentStop", "subagent_stop", "hook-subagent-stop"]
] as const;

/** A codex home with every Serai hook declared, and trust records for `trusted` only. */
function codexHome(trusted: readonly string[]): string {
  const home = mkdtempSync(join(tmpdir(), "serai-codex-doctor-"));
  fixtures.push(home);
  const codexDir = join(home, ".codex");
  mkdirSync(codexDir, { recursive: true });
  const hooksPath = join(codexDir, "hooks.json");
  const hooks: Record<string, unknown> = {};
  for (const [event, , verb] of CODEX_EVENTS) {
    hooks[event] = [{ hooks: [{ type: "command", command: `hub-hook ${verb} --surface codex --harness` }] }];
  }
  writeFileSync(hooksPath, JSON.stringify({ hooks }, null, 2));
  const lines = ['approval_policy = "on-request"', "", "[features]", "hooks = true", ""];
  for (const [event, token] of CODEX_EVENTS) {
    if (!trusted.includes(event)) continue;
    lines.push(`[hooks.state."${hooksPath}:${token}:0:0"]`, 'trusted_hash = "sha256:aa"', "");
  }
  writeFileSync(join(codexDir, "config.toml"), lines.join("\n"));
  return home;
}

function trustCheck(home: string) {
  const report = inspectWiring(home, ["codex"]);
  return report.surfaces
    .find((surface) => surface.surface === "codex")
    ?.checks.find((check) => check.name === "hooks_wired_untrusted");
}

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

describe("hooks_wired_untrusted", () => {
  const allEvents = CODEX_EVENTS.map(([event]) => event);

  it("passes when every declared hook carries a trust record", () => {
    const check = trustCheck(codexHome(allEvents));
    expect(check?.ok).toBe(true);
  });

  // The exact live shape CD-7 shipped into: SessionEnd newly wired, every other event trusted from
  // an earlier /hooks pass. Before this check, every doctor signal reported "wired and ready" while
  // the genuine closeout could not fire at all.
  it("fails and names the event when only the newly wired SessionEnd is untrusted", () => {
    const check = trustCheck(codexHome(allEvents.filter((event) => event !== "SessionEnd")));
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain("SessionEnd");
    expect(check?.detail).toContain("/hooks");
    // The remediation must be the operator gesture, not `hub update` — which cannot write trust.
    expect(check?.detail).not.toContain("hub update");
  });

  it("names every untrusted event, not just the first", () => {
    const check = trustCheck(codexHome(allEvents.filter((e) => e !== "SessionEnd" && e !== "PreCompact")));
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain("SessionEnd");
    expect(check?.detail).toContain("PreCompact");
  });

  it("treats an explicitly disabled record as untrusted", () => {
    const home = codexHome(allEvents);
    const hooksPath = join(home, ".codex", "hooks.json");
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        'approval_policy = "on-request"',
        "",
        "[features]",
        "hooks = true",
        "",
        `[hooks.state."${hooksPath}:session_end:0:0"]`,
        'trusted_hash = "sha256:aa"',
        "enabled = false",
        ""
      ].join("\n")
    );
    const check = trustCheck(home);
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain("SessionEnd");
  });

  // Operator decision (2026-08-31): an untrusted hook is a WARNING, not a wiring defect. `hub
  // connect` writes the hooks correctly and completely; only Codex can write the trust records. So
  // the surface stays wired and `missing` stays empty — otherwise every gate and script asserting
  // allWired would newly go red, including fleet lanes, which spawn with hook trust bypassed and
  // whose hooks therefore DO fire. The signal is carried on `hooksUntrusted` so the connect state
  // can still route the operator to /hooks.
  it("warns without unwiring the surface: check fails, missing stays empty, wired stays true", () => {
    const home = codexHome(allEvents.filter((event) => event !== "SessionEnd"));
    const report = inspectWiring(home, ["codex"]);
    const codex = report.surfaces.find((surface) => surface.surface === "codex");
    expect(codex?.checks.find((check) => check.name === "hooks_wired_untrusted")?.ok).toBe(false);
    expect(codex?.missing).not.toContain("hooks_wired_untrusted");
    expect(codex?.hooksUntrusted).toBe(true);
  });

  it("does not set hooksUntrusted when every hook is trusted", () => {
    const report = inspectWiring(codexHome(allEvents), ["codex"]);
    expect(report.surfaces.find((surface) => surface.surface === "codex")?.hooksUntrusted).toBeUndefined();
  });

  it("is a trust check, so it routes to the /hooks remediation rather than hub update", () => {
    expect(HOOK_TRUST_CHECK_NAMES.has("hooks_wired_untrusted")).toBe(true);
    expect(HOOK_TRUST_CHECK_NAMES.has("hooks_untrusted")).toBe(true);
    // A wiring check must NOT be in the set, or a real wiring gap would stop suggesting hub update.
    expect(HOOK_TRUST_CHECK_NAMES.has("session-end-hook")).toBe(false);
  });
});

describe("isAdvisoryWiringCheck", () => {
  // The `hub doctor --deep` round trip re-derives `missing` from `checks`. It must skip exactly
  // the checks inspectWiring already keeps out of `missing`, and nothing else.
  it.each(["hooks_wired_untrusted", "runtime-observed", "skill-projections", "skill-sync"])(
    "%s is advisory: reported, never a wiring defect",
    (name) => {
      expect(isAdvisoryWiringCheck(name)).toBe(true);
    }
  );

  it.each([
    // The legacy trust check also gates approval_policy and [features] hooks: a real defect.
    "hooks_untrusted",
    "hub-reachable",
    "agent-token-present",
    "project-binding",
    "session-start-hook",
    "session-end-hook",
    "mcp-server",
    "",
    "HOOKS_WIRED_UNTRUSTED",
    "hooks_wired_untrusted "
  ])("%j still counts as a wiring defect", (name) => {
    expect(isAdvisoryWiringCheck(name)).toBe(false);
  });

  it("agrees with inspectWiring: a fully declared but untrusted Codex home keeps the warning out of missing", () => {
    const surface = inspectWiring(codexHome([]), ["codex"]).surfaces.find((entry) => entry.surface === "codex");
    const failing = surface?.checks.filter((check) => !check.ok).map((check) => check.name) ?? [];
    expect(failing).toContain("hooks_wired_untrusted");
    expect(surface?.hooksUntrusted).toBe(true);
    // Every failing check is either advisory or listed in missing; none is silently dropped.
    for (const name of failing) {
      expect(surface?.missing.includes(name)).toBe(!isAdvisoryWiringCheck(name));
    }
  });
});
