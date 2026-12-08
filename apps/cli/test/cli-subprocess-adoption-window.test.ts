import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseJson, runHub } from "./cli-subprocess-helpers.js";

const fixtureRoot = mkdtempSync(join(tmpdir(), "serai-adoption-window-"));
afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }));

describe("adoption reporting window through the public CLI parser", () => {
  it.each([
    { args: [], expectedDays: 14 },
    { args: ["--days", "1"], expectedDays: 1 },
    { args: ["--windowDays", "1"], expectedDays: 1 },
    { args: ["--windowDays=3"], expectedDays: 3 },
    { args: ["--window-days=2"], expectedDays: 2 },
    { args: ["--window-days", "4"], expectedDays: 4 },
    { args: ["--days", "2", "--windowDays", "1"], expectedDays: 2 },
    { args: ["--windowDays", "1", "--days", "2"], expectedDays: 2 },
    { args: ["--", "--windowDays", "1"], expectedDays: 14 },
    { args: ["--query", "--", "--windowDays", "1"], expectedDays: 1 }
  ])("uses $expectedDays days for $args", async ({ args, expectedDays }) => {
    const result = await runHub([
      "adoption", "--json", "--workspace", "ws_demo", "--project", "proj_serai", ...args
    ], undefined, "", fixtureRoot);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    const payload = parseJson(result.stdout) as {
      windowDays: number;
      windowStart: string;
      coverage: { window: { start: string; end: string; days: number } };
    };
    expect(payload.windowDays).toBe(expectedDays);
    expect(payload.coverage.window.start).toBe(payload.windowStart);
    expect(payload.coverage.window.days).toBe(expectedDays);
    expect(Date.parse(payload.coverage.window.end) - Date.parse(payload.windowStart)).toBe(expectedDays * 86_400_000);
  });

  it("documents the working spelling and the existing --days precedence", async () => {
    const result = await runHub(["adoption", "--help"], undefined, "", fixtureRoot);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("hub adoption --windowDays 7 --json");
    expect(result.stdout).toContain("--days remains supported and takes precedence");
  });
});
