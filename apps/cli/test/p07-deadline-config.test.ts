import { describe, expect, it, vi } from "vitest";

import {
  hookMem0FailureSearchDebugEnabled,
  resolveHookMem0FailureSearchConfig
} from "../src/failure-search-queue.js";

describe("P07 failure-search effective configuration", () => {
  it.each([
    ["default", {}, { mode: "local-queue", source: "default", valid: true, validation: "accepted" }],
    ["explicit local", { SERAI_HOOK_MEM0_FAILURE_SEARCH: "0" }, { mode: "local-queue", source: "environment", valid: true, validation: "accepted" }],
    ["explicit debug", { SERAI_HOOK_MEM0_FAILURE_SEARCH: "1" }, { mode: "remote-debug", source: "environment", valid: true, remoteSearchTimeoutMs: 1500, validation: "accepted" }],
    ["invalid", { SERAI_HOOK_MEM0_FAILURE_SEARCH: "true" }, { mode: "local-queue", source: "environment", valid: false, validation: "invalid-defaulted-local" }]
  ] as const)("resolves %s without reflecting raw configuration", (_label, env, expected) => {
    const config = resolveHookMem0FailureSearchConfig(env as NodeJS.ProcessEnv);
    expect(config).toEqual(expected);
    expect(config).not.toHaveProperty("raw");
    expect(hookMem0FailureSearchDebugEnabled(env as NodeJS.ProcessEnv)).toBe(expected.mode === "remote-debug");
  });

  it("does not touch network while resolving the ordinary local path", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      expect(resolveHookMem0FailureSearchConfig({} as NodeJS.ProcessEnv)).toMatchObject({
        mode: "local-queue",
        source: "default",
        valid: true
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("pins the explicit debug path to the controlled 1500ms deadline", () => {
    expect(resolveHookMem0FailureSearchConfig({
      SERAI_HOOK_MEM0_FAILURE_SEARCH: "1"
    } as NodeJS.ProcessEnv)).toEqual({
      mode: "remote-debug",
      source: "environment",
      valid: true,
      remoteSearchTimeoutMs: 1500,
      validation: "accepted"
    });
  });
});
