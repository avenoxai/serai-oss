import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

function bodyWithEstimatedTokens(tokens: number): string {
  return "abc\n".repeat(tokens);
}

describe("hub CLI", () => {
describe("skill-validate command", () => {
    it("rejects the checked-in over-budget vertical pack through the spawned verb", async () => {
      const body = readFileSync(resolve(
        dirname(fileURLToPath(import.meta.url)),
        "../../../packages/core/test/fixtures/vertical-skill-packs/over-budget-bundle/SKILL.md"
      ), "utf8");
      const result = await runHub([
        "skill-validate", "--json", "--name", "Over Budget Vertical Pack", "--content", body
      ]);

      expect(result.code).toBe(1);
      expect(parseJson(result.stdout)).toMatchObject({
        valid: false,
        errors: [expect.stringMatching(/exceeds the 5000-token body budget/)]
      });
    });

    it("returns valid: true for a clean name", async () => {
      const result = await runHub([
        "skill-validate",
        "--json",
        "--name",
        "Valid Name"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { valid: boolean };
      expect(parsed.valid).toBe(true);
    });

    it("returns valid: false when content looks like a secret", async () => {
      const result = await runHub([
        "skill-validate",
        "--json",
        "--name",
        "Has sk-FAKE_TEST_TOKEN_XXXXXXXXXXXXXXXXXXX"
      ]);
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as { valid: boolean; errors: string[] };
      expect(parsed.valid).toBe(false);
      expect(parsed.errors.length).toBeGreaterThan(0);
    });

    it("refuses a body one estimated token over the hard budget through the verb", async () => {
      const result = await runHub([
        "skill-validate",
        "--json",
        "--name",
        "Oversized Verb Fixture",
        "--content",
        bodyWithEstimatedTokens(5_001)
      ]);
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as { valid: boolean; errors: string[] };
      expect(parsed.valid).toBe(false);
      expect(parsed.errors).toContainEqual(expect.stringMatching(
        /exceeds the 5000-token body budget.*~5001 tokens over 20004 bytes/
      ));
    });

    it("treats --slug as the validated skill name", async () => {
      const result = await runHub([
        "skill-validate",
        "--json",
        "--slug",
        "Has sk-FAKE_TEST_TOKEN_XXXXXXXXXXXXXXXXXXX"
      ]);
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as { valid: boolean; errors: string[] };
      expect(parsed.valid).toBe(false);
      expect(parsed.errors.length).toBeGreaterThan(0);
    });

    it("rejects --repoRoot instead of silently ignoring it", async () => {
      const result = await runHub(["skill-validate", "--json", "--repoRoot", "/tmp/not-read"]);
      expect(result.code).not.toBe(0);
      const parsed = parseJson(result.stdout) as { error?: { message?: string } };
      expect(parsed.error?.message).toContain("does not accept --repoRoot");
    });
  });
});
