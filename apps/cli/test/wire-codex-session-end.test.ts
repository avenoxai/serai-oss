import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureCodexConfig } from "../src/connect-config.js";
import { inspectWiring } from "../src/wire.js";

function readHooks(homeDir: string) {
  return JSON.parse(readFileSync(join(homeDir, ".codex", "hooks.json"), "utf8")) as {
    hooks?: Record<string, Array<{ matcher?: string; hooks?: Array<{ type?: string; command?: string }> }>>;
  };
}

describe("Codex SessionEnd wiring", () => {
  let homeDir: string;
  let priorPath: string | undefined;
  let priorHubInvocation: string | undefined;
  let priorHookInvocation: string | undefined;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "serai-wire-codex-session-end-"));
    priorPath = process.env.PATH;
    priorHubInvocation = process.env.SERAI_HUB_INVOCATION;
    priorHookInvocation = process.env.SERAI_HUB_HOOK_INVOCATION;
    const binDir = join(homeDir, "bin");
    mkdirSync(binDir, { recursive: true });
    for (const name of ["hub", "hub-hook"]) {
      const path = join(binDir, name);
      writeFileSync(path, "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(path, 0o755);
    }
    process.env.PATH = `${binDir}${delimiter}${priorPath ?? ""}`;
    process.env.SERAI_HUB_INVOCATION = "hub";
    process.env.SERAI_HUB_HOOK_INVOCATION = "hub-hook";
  });

  afterEach(() => {
    if (priorPath === undefined) delete process.env.PATH;
    else process.env.PATH = priorPath;
    if (priorHubInvocation === undefined) delete process.env.SERAI_HUB_INVOCATION;
    else process.env.SERAI_HUB_INVOCATION = priorHubInvocation;
    if (priorHookInvocation === undefined) delete process.env.SERAI_HUB_HOOK_INVOCATION;
    else process.env.SERAI_HUB_HOOK_INVOCATION = priorHookInvocation;
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("adds the genuine SessionEnd closeout to a fresh hooks.json", () => {
    const results = ensureCodexConfig(homeDir);
    const sessionEnd = readHooks(homeDir).hooks?.SessionEnd;

    expect(sessionEnd).toEqual([
      { hooks: [{ type: "command", command: "hub-hook hook-session-end --surface codex --harness" }] }
    ]);
    expect(results.find((result) => result.path.endsWith("hooks.json"))).toMatchObject({
      action: "write",
      reason: "harness-artifacts-rewritten"
    });
  });

  it("preserves existing entries and is byte-idempotent", () => {
    const hooksPath = join(homeDir, ".codex", "hooks.json");
    mkdirSync(join(homeDir, ".codex"), { recursive: true });
    writeFileSync(hooksPath, `${JSON.stringify({
      ownerNote: "preserve me",
      hooks: {
        SessionEnd: [{ hooks: [{ type: "command", command: "owner-session-end" }] }],
        CustomEvent: [{ hooks: [{ type: "command", command: "owner-custom-hook" }] }]
      }
    }, null, 2)}\n`);

    ensureCodexConfig(homeDir);
    const once = readFileSync(hooksPath, "utf8");
    const parsed = readHooks(homeDir);
    expect(parsed.hooks?.SessionEnd).toEqual([
      { hooks: [{ type: "command", command: "owner-session-end" }] },
      { hooks: [{ type: "command", command: "hub-hook hook-session-end --surface codex --harness" }] }
    ]);
    expect(parsed.hooks?.CustomEvent).toEqual([
      { hooks: [{ type: "command", command: "owner-custom-hook" }] }
    ]);

    const second = ensureCodexConfig(homeDir);
    expect(readFileSync(hooksPath, "utf8")).toBe(once);
    expect(second.find((result) => result.path === hooksPath)?.action).toBe("skip-unchanged");
  });

  it("doctor reports a missing SessionEnd hook and requires restart/repair", () => {
    ensureCodexConfig(homeDir);
    const hooksPath = join(homeDir, ".codex", "hooks.json");
    const parsed = readHooks(homeDir);
    delete parsed.hooks?.SessionEnd;
    writeFileSync(hooksPath, `${JSON.stringify(parsed, null, 2)}\n`);

    const surface = inspectWiring(homeDir, ["codex"]).surfaces[0];
    expect(surface?.checks.find((check) => check.name === "session-end-hook")).toMatchObject({ ok: false });
    expect(surface?.missing).toContain("session-end-hook");
    expect(surface?.restartRequired).toBe(true);
  });
});
