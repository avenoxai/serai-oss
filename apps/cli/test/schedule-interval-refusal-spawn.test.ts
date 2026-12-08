import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { parseJson, runHub } from "./cli-subprocess-helpers.js";
import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

useSpawnSuiteTimeouts();

// The handler suite covers the refusal on a raw flag record. This file runs the real binary, where
// the flag parser sits in front of the handler: `--intervalMinutes 0` parses to the number 0 and has
// to reach the interval refusal, and an empty value never gets past the parser. Neither may leave a
// one-shot schedule behind.
describe("hub schedules-create repeat interval refusals (spawned CLI)", () => {
  const tempDirs: string[] = [];
  const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function storeEnv(): { env: { SERAI_STORE_PATH: string }; storePath: string } {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "serai-cli-schedule-interval-")));
    tempDirs.push(dir);
    const storePath = join(dir, "store.jsonl");
    return { env: { SERAI_STORE_PATH: storePath }, storePath };
  }

  const create = (name: string, interval: string[], env: Record<string, string>) => runHub([
    "schedules-create", "--json", ...scope, "--name", name, "--targetKind", "tool",
    "--targetToolName", "hub.get_context", "--nextRunAt", "2026-10-10T00:00:00.000Z", ...interval
  ], env);

  async function scheduleNames(env: Record<string, string>): Promise<string[]> {
    const listed = await runHub(["schedules-list", "--json", "--workspace", "ws_demo", "--project", "proj_serai", "--limit", "1000"], env);
    expect(listed.code).toBe(0);
    return (parseJson(listed.stdout) as { schedules: Array<{ name: string }> }).schedules.map((item) => item.name);
  }

  it.each([
    ["a separate zero", ["--intervalMinutes", "0"]],
    ["an inline zero", ["--intervalMinutes=0"]],
    ["the kebab alias with zero", ["--interval-minutes", "0"]]
  ])("refuses %s with the interval sentence and stores no schedule", async (_label, interval) => {
    const { env, storePath } = storeEnv();
    const name = "Zero interval probe";

    const refused = await create(name, interval, env);

    expect(refused.code).not.toBe(0);
    const error = (parseJson(refused.stdout) as { error: { message: string } }).error;
    expect(error.message).toMatch(/intervalMinutes must be a positive integer/);
    expect(existsSync(storePath) ? readFileSync(storePath, "utf8") : "").not.toContain(name);
    expect(await scheduleNames(env)).not.toContain(name);
  });

  it.each([
    ["an inline empty value", ["--intervalMinutes="]],
    ["a separate empty value", ["--intervalMinutes", ""]]
  ])("refuses %s at the flag parser and stores no schedule", async (_label, interval) => {
    const { env, storePath } = storeEnv();
    const name = "Empty interval probe";

    const refused = await create(name, interval, env);

    expect(refused.code).toBe(2);
    const error = (parseJson(refused.stdout) as { error: { code: string; message: string } }).error;
    expect(error.code).toBe("invalid_arguments");
    expect(error.message).toMatch(/^Parsing --intervalMinutes Expected an integer but received:\s*$/);
    expect(existsSync(storePath) ? readFileSync(storePath, "utf8") : "").not.toContain(name);
    expect(await scheduleNames(env)).not.toContain(name);
  });

  // The control: the same command line with a real interval, and with none, does create a schedule,
  // so the refusals above are about the value and not about the fixture.
  it("creates a repeating schedule for a positive interval and a one-shot one when the flag is absent", async () => {
    const { env } = storeEnv();

    const repeating = await create("Hourly interval probe", ["--intervalMinutes", "60"], env);
    expect(repeating.code).toBe(0);
    expect((parseJson(repeating.stdout) as { schedule: { name: string; intervalMinutes?: number } }).schedule)
      .toMatchObject({ name: "Hourly interval probe", intervalMinutes: 60 });

    const oneShot = await create("One-shot interval probe", [], env);
    expect(oneShot.code).toBe(0);
    expect((parseJson(oneShot.stdout) as { schedule: { intervalMinutes?: number } }).schedule.intervalMinutes).toBeUndefined();

    const names = await scheduleNames(env);
    expect(names).toContain("Hourly interval probe");
    expect(names).toContain("One-shot interval probe");
  });
});
