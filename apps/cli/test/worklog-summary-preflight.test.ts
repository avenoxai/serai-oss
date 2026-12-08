import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { WORKLOG_SUMMARY_MAX } from "@serai/core";
import { preflightCliArguments } from "../src/cli-validators.js";
import { runHub } from "./cli-subprocess-helpers.js";

const unboundRoot = mkdtempSync(join(tmpdir(), "serai-worklog-preflight-"));

afterAll(() => rmSync(unboundRoot, { recursive: true, force: true }));

describe("worklog summary preflight", () => {
  it.each(["log", "worklog:append"])("rejects an oversized effective summary for %s", (command) => {
    const longText = "x".repeat(WORKLOG_SUMMARY_MAX + 1);
    const boundaryText = "x".repeat(WORKLOG_SUMMARY_MAX);
    expect(() => preflightCliArguments(command, { summary: longText })).toThrow(/Worklog summary must be at most \d+ characters/);
    expect(() => preflightCliArguments(command, { content: longText })).toThrow(/Worklog summary must be at most \d+ characters/);
    expect(() => preflightCliArguments(command, { summary: `  ${boundaryText}  ` })).not.toThrow();
    expect(() => preflightCliArguments(command, { summary: "short", content: longText })).not.toThrow();
    expect(() => preflightCliArguments(command, { summary: longText, idempotencyKey: "worklog-reconcile:entry:receipt" })).not.toThrow();
  });

  it.each([
    ["log", "--summary"],
    ["worklog", "--content"]
  ])("rejects %s before repository scope resolution", async (verb, textFlag) => {
    const args = verb === "worklog" ? [verb, "append"] : [verb];
    const result = await runHub([
      ...args,
      "--kind", "decision",
      "--title", "Title",
      textFlag, "x".repeat(WORKLOG_SUMMARY_MAX + 1),
      "--json"
    ], undefined, "", unboundRoot);

    expect(result.code).not.toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: { code: "invalid_arguments", message: expect.stringMatching(/Worklog summary must be at most \d+ characters/) }
    });
  });
});
