import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const closeoutBrief = readFileSync(fileURLToPath(new URL("./fixtures/usability-w0w1/lane-w0a-closeout-point-read.md", import.meta.url)), "utf8");
const cliProblemBrief = readFileSync(fileURLToPath(new URL("./fixtures/usability-w0w1/lane-w0c-cli-problem-envelope.md", import.meta.url)), "utf8");

describe("usability W0 fleet contracts", () => {
  it("keeps closeout enforcement once per session after an authoritative marker", () => {
    expect(closeoutBrief).toMatch(/preserve the once-per-session contract/i);
    expect(closeoutBrief).toMatch(/prior blocked marker, satisfied marker, or rating\/closeout prevents the checkpoint from repeating/i);
    expect(closeoutBrief).not.toMatch(/re-fires only until a rating or closeout/i);
  });

  it("keeps local-only connect exits outside the durable mutation guard", () => {
    expect(cliProblemBrief).toMatch(/classifier must be flag-aware/i);
    expect(cliProblemBrief).toMatch(/`connect --never` and `connect --dryRun` \(`--dry-run`\).*must bypass the guard/i);
    expect(cliProblemBrief).toMatch(/Applying `connect` is classified as a mutation/i);
    expect(cliProblemBrief).toMatch(/never construct a backend/i);
  });
});
