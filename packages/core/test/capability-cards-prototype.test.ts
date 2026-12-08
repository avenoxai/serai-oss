import { describe, expect, it } from "vitest";
import { computeDomainUsage } from "../src/capability-cards/usage.js";
import { HUB_TOOL_DOMAIN_MAP } from "../src/registry/control-verbs.js";
import type { ToolCallReceipt } from "../src/types.js";

function receiptFor(toolName: string): ToolCallReceipt {
  return { toolName } as ToolCallReceipt;
}

describe("computeDomainUsage prototype guard", () => {
  it("ignores prototype methods passed as toolName", () => {
    const receipts = [{ toolName: "toString" } as any];
    const usage = computeDomainUsage(receipts);
    expect(usage.size).toBe(0);
  });

  it.each(["constructor", "__proto__", "hasOwnProperty", "valueOf", "isPrototypeOf", "__defineGetter__", ""])(
    "counts nothing for the inherited or empty name %j",
    (toolName) => {
      expect(computeDomainUsage([receiptFor(toolName)]).size).toBe(0);
    }
  );

  it("still counts every registered tool under its own domain, and only string domains become keys", () => {
    const registered = Object.entries(HUB_TOOL_DOMAIN_MAP);
    expect(registered.length).toBeGreaterThan(0);
    const [toolName, domain] = registered[0]!;
    const usage = computeDomainUsage([
      receiptFor(toolName),
      receiptFor("toString"),
      receiptFor(toolName),
      receiptFor("not_a_registered_tool")
    ]);
    expect(usage.get(domain!)).toBe(2);
    expect([...usage.keys()]).toEqual([domain]);
    expect([...usage.keys()].every((key) => typeof key === "string")).toBe(true);
  });

  it("returns an empty map for no receipts", () => {
    expect(computeDomainUsage([]).size).toBe(0);
  });
});
