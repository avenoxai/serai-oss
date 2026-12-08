import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import {
  remainingCappedContextTokens,
  USER_PROMPT_ADDITIONAL_CONTEXT_TOKEN_CAP
} from "../src/harness.js";
import { SKILL_HINT_BLOCK_TOKEN_BUDGET } from "../src/context/skill-hints.js";
import { countTokens } from "../src/tokenizer.js";

/**
 * W0.2 (DESIGN D14, brief contract 3).
 *
 * `joinCappedContextParts` caps the JOINED UserPromptSubmit context, but every part used to be
 * rendered as though it owned the whole cap. The `skill-hints` part is atomic, so the first part
 * that overshot the shared remainder was deleted WHOLE — and since `skill-hints` sits behind
 * `staleness` and `context-rules`, any rendered staleness escalation could silence the hints by
 * construction. This helper is the arithmetic that fixes it: what is actually left, separator
 * included.
 */
describe("remainingCappedContextTokens", () => {
  it("returns the whole cap when nothing precedes the part", () => {
    expect(remainingCappedContextTokens([], 900)).toBe(900);
    expect(remainingCappedContextTokens([undefined, undefined], 900)).toBe(900);
    expect(remainingCappedContextTokens(["", "   ", "\n"], 900)).toBe(900);
  });

  it("charges the preceding parts and the separator that will precede this one", () => {
    const first = "Serai staleness check:\n- Durable context changed since the last prompt frame.";
    const remaining = remainingCappedContextTokens([first], 900);

    // The `\n\n` the join will insert is spent too — budgeting without it overstates the room by
    // exactly the separator, which is how an "exactly fits" render became an over-budget one.
    expect(remaining).toBe(900 - countTokens(`${first}\n\n`, "mixed"));
    expect(remaining).toBeLessThan(900 - countTokens(first, "mixed") + 1);
  });

  it("charges every preceding part, joined the way the caller will join them", () => {
    const first = "Serai staleness check:";
    const second = "Project context rules:\n- rule body";
    const remaining = remainingCappedContextTokens([first, second], 900);

    expect(remaining).toBe(900 - countTokens(`${first}\n\n${second}\n\n`, "mixed"));
    expect(remaining).toBeLessThan(remainingCappedContextTokens([first], 900));
  });

  it("skips blank and undefined parts instead of charging a phantom separator for them", () => {
    const only = "Serai staleness check:";

    expect(remainingCappedContextTokens([undefined, only, "   "], 900))
      .toBe(remainingCappedContextTokens([only], 900));
  });

  it("trims each part the same way the join will, so leading whitespace is never charged", () => {
    const padded = "   Serai staleness check:   ";

    expect(remainingCappedContextTokens([padded], 900))
      .toBe(remainingCappedContextTokens([padded.trim()], 900));
  });

  it("floors at zero rather than handing a renderer a negative ceiling", () => {
    const huge = "overflow ".repeat(4_000);

    expect(countTokens(huge, "mixed")).toBeGreaterThan(900);
    expect(remainingCappedContextTokens([huge], 900)).toBe(0);
  });

  it("is monotonically non-increasing as parts are added", () => {
    const parts = ["alpha ".repeat(20), "beta ".repeat(40), "gamma ".repeat(60)];
    const remainders = parts.map((_, index) => remainingCappedContextTokens(parts.slice(0, index + 1), 900));

    for (let index = 1; index < remainders.length; index += 1) {
      expect(remainders[index]!).toBeLessThanOrEqual(remainders[index - 1]!);
    }
  });
});

describe("shared prompt token budget", () => {
  it("keeps the default hint ceiling equal to the shared prompt cap", () => {
    expect(SKILL_HINT_BLOCK_TOKEN_BUDGET).toBe(USER_PROMPT_ADDITIONAL_CONTEXT_TOKEN_CAP);
  });

  it("defines the coupled constants in a cycle-free leaf module", async () => {
    const [budgetSource, harnessSource, skillHintsSource] = await Promise.all([
      readFile(new URL("../src/prompt-token-budgets.ts", import.meta.url), "utf8"),
      readFile(new URL("../src/harness.ts", import.meta.url), "utf8"),
      readFile(new URL("../src/context/skill-hints.ts", import.meta.url), "utf8")
    ]);

    expect(budgetSource).not.toMatch(/^import\s/m);
    expect(harnessSource).toContain('from "./prompt-token-budgets.js"');
    expect(skillHintsSource).toContain('from "../prompt-token-budgets.js"');
    expect(harnessSource).not.toMatch(/USER_PROMPT_ADDITIONAL_CONTEXT_TOKEN_CAP\s*=\s*900/);
    expect(skillHintsSource).not.toMatch(/SKILL_HINT_BLOCK_TOKEN_BUDGET\s*=\s*900/);
  });

  it("makes the unsqueezed remainder exactly the default hint ceiling", () => {
    expect(remainingCappedContextTokens([], USER_PROMPT_ADDITIONAL_CONTEXT_TOKEN_CAP))
      .toBe(SKILL_HINT_BLOCK_TOKEN_BUDGET);
  });
});
