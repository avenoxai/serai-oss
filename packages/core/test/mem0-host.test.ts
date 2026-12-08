import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MEM0_BOOT_TIMEOUT_DEFAULT_MS,
  MEM0_CONTEXT_TIMEOUT_MS,
  contextInputWantsExternalMemory,
  mem0BootTimeoutMs,
  mem0DeadlineForFramePurpose,
  parseMem0SearchHits,
  resolveMem0CredentialOnStore,
  resolveMem0HostCredential
} from "../src/mem0-host.js";
import { createDemoDataset } from "../src/fixtures.js";
import { buildMem0WorkspaceSecretCredentialRef } from "../src/mem0.js";
import { setWorkspaceSecretOnStore } from "../src/secrets.js";
import { InMemoryHubStore } from "../src/store.js";

const env = (value?: string): NodeJS.ProcessEnv =>
  value === undefined ? {} : { SERAI_MEM0_BOOT_TIMEOUT_MS: value };

describe("mem0BootTimeoutMs", () => {
  it("returns the default when the override is unset or blank", () => {
    expect(mem0BootTimeoutMs(env())).toBe(MEM0_BOOT_TIMEOUT_DEFAULT_MS);
    expect(mem0BootTimeoutMs(env(""))).toBe(MEM0_BOOT_TIMEOUT_DEFAULT_MS);
    expect(mem0BootTimeoutMs(env("   "))).toBe(MEM0_BOOT_TIMEOUT_DEFAULT_MS);
  });

  it.each(["abc", "NaN", "Infinity", "1e", "12px", "-1", "-500", "0", "0.4"])(
    "falls back to the default on invalid/sub-1 input %p",
    (value) => {
      expect(mem0BootTimeoutMs(env(value))).toBe(MEM0_BOOT_TIMEOUT_DEFAULT_MS);
    }
  );

  it.each([
    ["1", 1],
    ["200", 200],
    ["350.9", 350],
    ["1500", 1500]
  ])("honors a valid override %p (floored to an integer)", (value, expected) => {
    expect(mem0BootTimeoutMs(env(value))).toBe(expected);
  });

  it("clamps an over-large override to the explicit-read deadline (no unbounded timer)", () => {
    expect(mem0BootTimeoutMs(env("1501"))).toBe(MEM0_CONTEXT_TIMEOUT_MS);
    expect(mem0BootTimeoutMs(env("999999"))).toBe(MEM0_CONTEXT_TIMEOUT_MS);
    expect(mem0BootTimeoutMs(env(String(Number.MAX_SAFE_INTEGER)))).toBe(MEM0_CONTEXT_TIMEOUT_MS);
  });

  it("never resolves above the explicit-read deadline or below 1ms (invariant)", () => {
    for (const v of [undefined, "", "abc", "-5", "0", "250", "9e9"]) {
      const ms = mem0BootTimeoutMs(env(v));
      expect(ms).toBeGreaterThanOrEqual(1);
      expect(ms).toBeLessThanOrEqual(MEM0_CONTEXT_TIMEOUT_MS);
    }
  });

  it("keeps the boot default strictly tighter than the explicit-read deadline", () => {
    expect(MEM0_BOOT_TIMEOUT_DEFAULT_MS).toBeLessThan(MEM0_CONTEXT_TIMEOUT_MS);
  });
});

describe("mem0DeadlineForFramePurpose", () => {
  it("uses the snappy boot budget for the latency-sensitive live-search purposes (boot + reanchor)", () => {
    // ctx-audit-v1 P2c: reanchor re-grounds a running agent mid-session and is just as
    // latency-sensitive as boot, so it shares the bounded best-effort deadline.
    expect(mem0DeadlineForFramePurpose("boot", {})).toBe(MEM0_BOOT_TIMEOUT_DEFAULT_MS);
    expect(mem0DeadlineForFramePurpose("reanchor", {})).toBe(MEM0_BOOT_TIMEOUT_DEFAULT_MS);
  });

  it("keeps the full explicit-read deadline for every non-live-search purpose", () => {
    for (const purpose of [undefined, null, "", "gate", "delegate", "liveness", "unknown", 42]) {
      expect(mem0DeadlineForFramePurpose(purpose, {})).toBe(MEM0_CONTEXT_TIMEOUT_MS);
    }
  });

  it("honors the injected SERAI_MEM0_BOOT_TIMEOUT_MS override for the short-deadline purposes", () => {
    expect(mem0DeadlineForFramePurpose("boot", { SERAI_MEM0_BOOT_TIMEOUT_MS: "250" })).toBe(250);
    expect(mem0DeadlineForFramePurpose("reanchor", { SERAI_MEM0_BOOT_TIMEOUT_MS: "250" })).toBe(250);
    // The override never lifts a non-live-search purpose off the full deadline.
    expect(mem0DeadlineForFramePurpose("gate", { SERAI_MEM0_BOOT_TIMEOUT_MS: "250" })).toBe(MEM0_CONTEXT_TIMEOUT_MS);
  });
});

describe("resolveMem0HostCredential", () => {
  it("returns undefined for a missing or non-vault credential ref (never calls the provider unauth)", () => {
    const withKeys = { SERAI_MEM0_API_KEY: "sk-serai", MEM0_API_KEY: "sk-mem0" };
    expect(resolveMem0HostCredential(undefined, withKeys)).toBeUndefined();
    expect(resolveMem0HostCredential("", withKeys)).toBeUndefined();
    expect(resolveMem0HostCredential("vault://other/key", withKeys)).toBeUndefined();
    expect(resolveMem0HostCredential("mem0/key", withKeys)).toBeUndefined();
  });

  it("resolves a vault ref to the trimmed key, preferring SERAI_MEM0_API_KEY over MEM0_API_KEY", () => {
    expect(resolveMem0HostCredential("vault://mem0/default", { SERAI_MEM0_API_KEY: "  sk-serai  ", MEM0_API_KEY: "sk-mem0" })).toBe("sk-serai");
    expect(resolveMem0HostCredential("vault://mem0/default", { MEM0_API_KEY: "  sk-mem0  " })).toBe("sk-mem0");
  });

  it("requires an exact workspace match before resolving a full-form ref", () => {
    const withValue = { MEM0_API_KEY: "fixture-value" };
    expect(resolveMem0HostCredential("vault://mem0/ws_demo/agent_codex", withValue)).toBeUndefined();
    expect(resolveMem0HostCredential("vault://mem0/ws_demo/agent_codex", withValue, "ws_other_tenant")).toBeUndefined();
    expect(resolveMem0HostCredential("vault://mem0/ws_demo/agent_codex", withValue, "ws_demo")).toBe("fixture-value");
  });

  it.each([
    "vault://mem0/ws_demo",
    "vault://mem0/ws_demo/agent_codex/extra",
    "vault://mem0/"
  ])("rejects malformed full-form ref %s even when a machine-global value exists", (credentialRef) => {
    expect(resolveMem0HostCredential(credentialRef, { MEM0_API_KEY: "fixture-value" }, "ws_demo"))
      .toBeUndefined();
  });

  it("returns undefined for a vault ref when neither key is set or both are blank", () => {
    expect(resolveMem0HostCredential("vault://mem0/default", {})).toBeUndefined();
    expect(resolveMem0HostCredential("vault://mem0/default", { SERAI_MEM0_API_KEY: "   ", MEM0_API_KEY: "" })).toBeUndefined();
  });
});

describe("resolveMem0CredentialOnStore", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("prefers the encrypted workspace secret over the legacy host environment", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "SERAI_MEM0_API_KEY",
      value: "mem0-store-credential"
    });

    expect(await resolveMem0CredentialOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      credentialRef: buildMem0WorkspaceSecretCredentialRef(),
      env: { MEM0_API_KEY: "mem0-env-credential" }
    })).toBe("mem0-store-credential");
  });

  it("keeps the legacy vault ref working through the host environment during migration", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(await resolveMem0CredentialOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      credentialRef: "vault://mem0/ws_demo/agent_codex",
      env: { MEM0_API_KEY: "mem0-env-credential" }
    })).toBe("mem0-env-credential");
  });

  it("reads the workspace secret for a legacy vault ref that names THIS workspace", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "SERAI_MEM0_API_KEY",
      value: "mem0-store-credential"
    });

    expect(await resolveMem0CredentialOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      credentialRef: "vault://mem0/ws_demo/agent_codex",
      env: {}
    })).toBe("mem0-store-credential");
  });

  // Boundary regression: every `vault://mem0/` prefix used to read THIS workspace's secret, so a
  // ref naming another tenant was answered with the local key. Hub custody and its host-env
  // migration fallback are both limited to a full-form ref that names this workspace.
  it.each([
    ["a ref naming another workspace", "vault://mem0/ws_other_tenant/agent_codex"],
    ["a ref with no actor segment", "vault://mem0/ws_demo"],
    ["a ref with an extra path segment", "vault://mem0/ws_demo/agent_codex/extra"]
  ])("never answers %s with this workspace's stored secret", async (_label, credentialRef) => {
    const store = new InMemoryHubStore(createDemoDataset());
    setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "SERAI_MEM0_API_KEY",
      value: "mem0-store-credential"
    });

    expect(await resolveMem0CredentialOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      credentialRef,
      env: { MEM0_API_KEY: "fixture-value" }
    })).toBeUndefined();
  });

  it.each([undefined, "", "vault://other/key"])("does not resolve missing or unrelated references: %s", async (credentialRef) => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(await resolveMem0CredentialOnStore(store, {
      workspaceId: "ws_demo", projectId: "proj_serai", credentialRef, env: { MEM0_API_KEY: "fixture-value" }
    })).toBeUndefined();
  });
});

describe("parseMem0SearchHits", () => {
  it("reads every supported envelope shape (array / results / memories / data)", () => {
    const hit = { id: "m1", memory: "remembered" };
    expect(parseMem0SearchHits([hit])).toHaveLength(1);
    expect(parseMem0SearchHits({ results: [hit] })).toHaveLength(1);
    expect(parseMem0SearchHits({ memories: [hit] })).toHaveLength(1);
    expect(parseMem0SearchHits({ data: [hit] })).toHaveLength(1);
    expect(parseMem0SearchHits({ nothing: [hit] })).toHaveLength(0);
    expect(parseMem0SearchHits({})).toHaveLength(0);
  });

  it("normalizes id/score/text fallbacks and drops rows without an id", () => {
    const parsed = parseMem0SearchHits([
      { memory_id: "m2", relevance: 0.7, content: "via content", metadata: { subject: "x" } },
      { score: 1, memory: "no id here" },
      "not-an-object"
    ]);
    expect(parsed).toEqual([
      { id: "m2", memory: undefined, text: "via content", score: 0.7, metadata: { subject: "x" } }
    ]);
  });

  it("ignores non-object metadata and array metadata", () => {
    const [hit] = parseMem0SearchHits([{ id: "m3", metadata: ["not", "a", "record"] }]);
    expect(hit?.metadata).toBeUndefined();
  });
});

describe("contextInputWantsExternalMemory", () => {
  it("wants external memory only for the live-search purposes when enabled", () => {
    expect(contextInputWantsExternalMemory({ framePurpose: "boot" }, true)).toBe(true);
    expect(contextInputWantsExternalMemory({ framePurpose: "reanchor" }, true)).toBe(true);
  });

  it("does not want external memory for other purposes or when disabled", () => {
    expect(contextInputWantsExternalMemory({ framePurpose: "gate" }, true)).toBe(false);
    expect(contextInputWantsExternalMemory({ framePurpose: "liveness" }, true)).toBe(false);
    expect(contextInputWantsExternalMemory({ framePurpose: undefined }, true)).toBe(false);
    expect(contextInputWantsExternalMemory({ framePurpose: "boot" }, false)).toBe(false);
  });
});
