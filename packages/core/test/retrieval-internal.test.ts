import { describe, expect, it } from "vitest";

import { tokens } from "../src/retrieval/internal.js";

describe("retrieval token expansion", () => {
  it.each(["constructor", "toString", "hasOwnProperty"])(
    "treats prototype token %s as plain text",
    (token) => {
      expect(() => tokens(token)).not.toThrow();
      const result = tokens(token);
      expect(result.length).toBeGreaterThan(0);
      expect(result.every((item) => typeof item === "string")).toBe(true);
    }
  );

  it("still expands owned synonym and acronym entries", () => {
    expect(tokens("approval mcp")).toEqual(expect.arrayContaining(["gate", "policy", "model", "context", "protocol"]));
  });

  it("keeps expansion output stable across repeated calls", () => {
    const first = tokens("approval approval mcp tool routing");
    const second = tokens("approval approval mcp tool routing");

    expect(second).toEqual(first);
    expect(new Set(second).size).toBe(second.length);
    expect(second).toEqual(expect.arrayContaining(["approval", "gate", "policy", "mcp", "model", "tool", "connector"]));
  });
});
