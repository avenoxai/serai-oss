import { describe, expect, it } from "vitest";

import { goalIdFromFlag, sessionIntentFromFlag } from "../src/cli-validators.js";

// Sticky-lens CLI contract (ctx-v2 P4): omitted --intent inherits the persisted
// actor-scope intent, --intent "" is the explicit clear signal, anything else binds.
describe("sessionIntentFromFlag", () => {
  it("maps an omitted flag to undefined (inherit)", () => {
    expect(sessionIntentFromFlag(undefined)).toBeUndefined();
  });

  it.each([
    ["empty string", ""],
    ["whitespace only", "   "],
    ["tab/newline whitespace", "\t\n"]
  ])("maps %s to null (explicit clear)", (_label, value) => {
    expect(sessionIntentFromFlag(value)).toBeNull();
  });

  it("passes a real intent through verbatim, preserving inner whitespace", () => {
    expect(sessionIntentFromFlag("security review")).toBe("security review");
    expect(sessionIntentFromFlag("  docs only  ")).toBe("  docs only  ");
  });

  it("stringifies non-string flag values before deciding", () => {
    expect(sessionIntentFromFlag(0)).toBe("0");
    expect(sessionIntentFromFlag(false)).toBe("false");
  });
});

describe("goalIdFromFlag", () => {
  it("maps an omitted flag to undefined so normal inheritance can run", () => {
    expect(goalIdFromFlag(undefined)).toBeUndefined();
  });

  it.each(["null", "NULL", " Null ", "", "   "])("maps %j to null (explicit clear)", (value) => {
    expect(goalIdFromFlag(value)).toBeNull();
  });

  it("passes a real goal id or name through verbatim", () => {
    expect(goalIdFromFlag("goal_123")).toBe("goal_123");
    expect(goalIdFromFlag("  shipping sprint  ")).toBe("  shipping sprint  ");
  });
});
