import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  codexHookTrustFromTables,
  codexHookTrustKey,
  codexTrustEventToken,
  probeCodexHookTrust
} from "../src/codex-hook-trust.js";

const fixtures: string[] = [];

function codexHome(configBody: string | undefined): string {
  const dir = mkdtempSync(join(tmpdir(), "serai-codex-trust-"));
  fixtures.push(dir);
  mkdirSync(join(dir, ".codex"), { recursive: true });
  writeFileSync(join(dir, ".codex", "hooks.json"), JSON.stringify({ SessionEnd: [] }));
  if (configBody !== undefined) writeFileSync(join(dir, ".codex", "config.toml"), configBody);
  return dir;
}

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

describe("codexTrustEventToken", () => {
  it.each([
    ["SessionStart", "session_start"],
    ["UserPromptSubmit", "user_prompt_submit"],
    ["PreToolUse", "pre_tool_use"],
    ["PermissionRequest", "permission_request"],
    ["PostToolUse", "post_tool_use"],
    ["Stop", "stop"],
    ["SessionEnd", "session_end"],
    ["PreCompact", "pre_compact"],
    ["PostCompact", "post_compact"],
    ["SubagentStart", "subagent_start"],
    ["SubagentStop", "subagent_stop"]
  ])("maps %s to %s", (event, token) => {
    expect(codexTrustEventToken(event)).toBe(token);
  });

  it("returns undefined for an event Codex does not record", () => {
    expect(codexTrustEventToken("NotAnEvent")).toBeUndefined();
  });
});

describe("codexHookTrustKey", () => {
  it("quotes the path inside the table name, because the section name includes the quotes", () => {
    expect(codexHookTrustKey("/home/a/.codex/hooks.json", "SessionEnd")).toBe(
      'hooks.state."/home/a/.codex/hooks.json:session_end:0:0"'
    );
  });

  it("carries the group and hook indexes", () => {
    expect(codexHookTrustKey("/h/hooks.json", "SessionStart", 1, 2)).toBe(
      'hooks.state."/h/hooks.json:session_start:1:2"'
    );
  });

  it("is undefined for an unmappable event rather than inventing a token", () => {
    expect(codexHookTrustKey("/h/hooks.json", "Nope")).toBeUndefined();
  });
});

describe("codexHookTrustFromTables", () => {
  const path = "/h/hooks.json";
  const key = codexHookTrustKey(path, "SessionEnd")!;

  function tables(entries: Record<string, Record<string, string>>) {
    return new Map(
      Object.entries(entries).map(([name, values]) => [name, { values: new Map(Object.entries(values)) }])
    );
  }

  it("reports trusted for a record carrying a hash and no enabled key", () => {
    expect(
      codexHookTrustFromTables(tables({ [key]: { trusted_hash: "sha256:ab" } }), path, "SessionEnd")
    ).toBe("trusted");
  });

  it("treats an explicit enabled = true as trusted", () => {
    expect(
      codexHookTrustFromTables(tables({ [key]: { trusted_hash: "sha256:ab", enabled: "true" } }), path, "SessionEnd")
    ).toBe("trusted");
  });

  it("reports disabled when the record is explicitly turned off", () => {
    expect(
      codexHookTrustFromTables(tables({ [key]: { trusted_hash: "sha256:ab", enabled: "false" } }), path, "SessionEnd")
    ).toBe("disabled");
  });

  it("reports untrusted when no record exists for the slot", () => {
    expect(codexHookTrustFromTables(tables({}), path, "SessionEnd")).toBe("untrusted");
  });

  // The live-defect shape: another hooks.json's SessionEnd is trusted, ours is not. Matching on the
  // event token alone (rather than the full path-scoped key) would call this trusted and hide the bug.
  it("does not accept a different hooks.json's record for the same event", () => {
    const foreign = codexHookTrustKey("/other/hooks.json", "SessionEnd")!;
    expect(
      codexHookTrustFromTables(tables({ [foreign]: { trusted_hash: "sha256:ab" } }), path, "SessionEnd")
    ).toBe("untrusted");
  });

  it("does not accept a different event's record for the same file", () => {
    const stop = codexHookTrustKey(path, "Stop")!;
    expect(
      codexHookTrustFromTables(tables({ [stop]: { trusted_hash: "sha256:ab" } }), path, "SessionEnd")
    ).toBe("untrusted");
  });

  it("does not accept a different hook index's record", () => {
    const other = codexHookTrustKey(path, "SessionEnd", 1, 0)!;
    expect(
      codexHookTrustFromTables(tables({ [other]: { trusted_hash: "sha256:ab" } }), path, "SessionEnd", 0, 0)
    ).toBe("untrusted");
  });

  it("reports untrusted when the record exists but carries no hash", () => {
    expect(codexHookTrustFromTables(tables({ [key]: {} }), path, "SessionEnd")).toBe("untrusted");
  });
});

describe("probeCodexHookTrust", () => {
  it("reads a trusted record off disk", () => {
    const home = codexHome(
      `[hooks.state."${join("HOME", ".codex", "hooks.json")}:session_end:0:0"]\ntrusted_hash = "sha256:aa"\n`
    );
    // rewrite with the real resolved path
    const real = join(home, ".codex", "hooks.json");
    writeFileSync(
      join(home, ".codex", "config.toml"),
      `[hooks.state."${real}:session_end:0:0"]\ntrusted_hash = "sha256:aa"\n`
    );
    expect(probeCodexHookTrust(home, "SessionEnd").trust).toBe("trusted");
  });

  it("reports untrusted when the config has other events but not this one", () => {
    const home = codexHome("");
    const real = join(home, ".codex", "hooks.json");
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        `[hooks.state."${real}:session_start:0:0"]`,
        'trusted_hash = "sha256:aa"',
        "",
        `[hooks.state."${real}:stop:0:0"]`,
        'trusted_hash = "sha256:bb"',
        ""
      ].join("\n")
    );
    const probe = probeCodexHookTrust(home, "SessionEnd");
    expect(probe.trust).toBe("untrusted");
    expect(probe.key).toContain("session_end:0:0");
  });

  it("reports disabled for an explicitly disabled record", () => {
    const home = codexHome("");
    const real = join(home, ".codex", "hooks.json");
    writeFileSync(
      join(home, ".codex", "config.toml"),
      `[hooks.state."${real}:session_end:0:0"]\ntrusted_hash = "sha256:aa"\nenabled = false\n`
    );
    expect(probeCodexHookTrust(home, "SessionEnd").trust).toBe("disabled");
  });

  it("stops at the next table so a later record cannot leak into this one", () => {
    const home = codexHome("");
    const real = join(home, ".codex", "hooks.json");
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        `[hooks.state."${real}:session_end:0:0"]`,
        "",
        `[hooks.state."${real}:stop:0:0"]`,
        'trusted_hash = "sha256:bb"',
        ""
      ].join("\n")
    );
    // our slot's table is present but empty — the hash below belongs to `stop`, not to us
    expect(probeCodexHookTrust(home, "SessionEnd").trust).toBe("untrusted");
  });

  it("reports unknown, not untrusted, when config.toml is absent", () => {
    const home = codexHome(undefined);
    expect(probeCodexHookTrust(home, "SessionEnd").trust).toBe("unknown");
  });

  // A real config.toml is hundreds of KB and contains lines a minimal TOML reader rejects. The
  // probe must not care: it scans for one section and two keys.
  it("survives surrounding lines a strict parser would reject", () => {
    const home = codexHome("");
    const real = join(home, ".codex", "hooks.json");
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        "[some.exotic]",
        "inline = { a = 1, b = [2, 3] }",
        "multi = '''",
        "not = valid",
        "'''",
        `[hooks.state."${real}:session_end:0:0"]`,
        'trusted_hash = "sha256:aa"',
        ""
      ].join("\n")
    );
    expect(probeCodexHookTrust(home, "SessionEnd").trust).toBe("trusted");
  });
});
