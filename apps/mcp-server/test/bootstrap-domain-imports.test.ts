// W-36-19 (gptpro-0916 issue 36, Pro §7) — the startup domain-module IMPORT phase runs
// concurrently, while REGISTRATION stays in the deterministic BOOTSTRAP_DOMAINS order.
//
// Registration order is what determines the bytes of the very first `tools/list` response an
// agent ever sees, so it is pinned here as a two-arm differential rather than assumed: arm A
// forces the old strictly-sequential import+register order by pre-registering every bootstrap
// domain before `../src/index.js` is imported (the module's own startup phase then finds every
// domain already memoized and is a no-op); arm B boots `../src/index.js` cold and lets the
// startup phase do the work. The two first-manifest digests must be identical.

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type ListedTool = { name: string };
type BootedManifest = { names: string[]; digest: string; loadedDomains: string[] };

const repoFixtures: string[] = [];

function makeRepoFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "serai-mcp-bootstrap-imports-"));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, ".serai"));
  writeFileSync(
    join(root, ".serai/config.json"),
    JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })
  );
  repoFixtures.push(root);
  return root;
}

/**
 * Boot one fresh module graph and capture the FIRST tools/list response.
 *
 * `preregisterSequentially` reproduces the pre-W-36-19 startup shape: every bootstrap domain is
 * imported AND registered one at a time, in BOOTSTRAP_DOMAINS order, before index.js runs its own
 * startup phase.
 */
async function bootFirstManifest(options: { preregisterSequentially: boolean }): Promise<BootedManifest> {
  vi.resetModules();
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

  if (options.preregisterSequentially) {
    const domainModules = await import("../src/domain-modules.js");
    for (const domain of domainModules.BOOTSTRAP_DOMAINS) {
      await domainModules.ensureDomainModule(domain);
    }
  }

  const mod = (await import("../src/index.js")) as {
    server: { connect(transport: unknown): Promise<void>; close(): Promise<void> };
  };
  const { loadedDomainModules } = await import("../src/domain-modules.js");

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mod.server.connect(serverTransport);
  const client = new Client({ name: "bootstrap-domain-imports", version: "0.0.0" });
  try {
    await client.connect(clientTransport);
    const listed = await client.listTools();
    const tools = listed.tools as ListedTool[];
    return {
      names: tools.map((tool) => tool.name),
      digest: createHash("sha256").update(JSON.stringify(listed.tools)).digest("hex"),
      loadedDomains: [...loadedDomainModules()]
    };
  } finally {
    await client.close();
    await mod.server.close();
  }
}

beforeEach(() => {
  const repoRoot = makeRepoFixture();
  vi.stubEnv("HOME", repoRoot);
  vi.stubEnv("SERAI_REPO_ROOT", repoRoot);
  vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
  vi.stubEnv("SERAI_MCP_ADVERTISE_FULL_CATALOG", "");
  vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
  vi.stubEnv("SERAI_AUTH_MODE", "demo");
  vi.stubEnv("SERAI_CONTEXT_CACHE_PATH", "off");
  delete process.env.SERAI_MCP_ADVERTISE_FULL_CATALOG;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

afterAll(() => {
  for (const root of repoFixtures) rmSync(root, { recursive: true, force: true });
});

describe("startup domain-module import phase (W-36-19)", () => {
  it("publishes a first tools/list identical to strictly-sequential import+registration", async () => {
    const sequential = await bootFirstManifest({ preregisterSequentially: true });
    const startupPhase = await bootFirstManifest({ preregisterSequentially: false });

    // The invariant: concurrent imports must not reorder (or drop) a single byte of the first
    // manifest relative to the sequential order.
    expect(startupPhase.names).toEqual(sequential.names);
    expect(startupPhase.digest).toBe(sequential.digest);
    expect([...startupPhase.loadedDomains].sort()).toEqual([...sequential.loadedDomains].sort());
  });

  it("produces a byte-identical first manifest across repeated cold boots", async () => {
    // Concurrency must not make the manifest a race: two independent cold boots of the same
    // module graph shape must agree exactly.
    const first = await bootFirstManifest({ preregisterSequentially: false });
    const second = await bootFirstManifest({ preregisterSequentially: false });
    expect(second.digest).toBe(first.digest);
    expect(second.names).toEqual(first.names);
  });

  it("registers exactly the bootstrap domains and exactly the bootstrap tool set", async () => {
    const booted = await bootFirstManifest({ preregisterSequentially: false });
    const { BOOTSTRAP_DOMAINS } = await import("../src/domain-modules.js");
    const { BOOTSTRAP_TOOLS } = await import("../src/tool-domains.js");

    expect([...booted.loadedDomains].sort()).toEqual([...BOOTSTRAP_DOMAINS].sort());
    expect(booted.loadedDomains).not.toContain("memory");
    expect(new Set(booted.names)).toEqual(new Set(BOOTSTRAP_TOOLS));
    expect(booted.names.length).toBe(BOOTSTRAP_TOOLS.size);
    // No duplicate registration slipped through the memoization.
    expect(new Set(booted.names).size).toBe(booted.names.length);
  });
});

describe("ensureDomainModule", () => {
  it("registers exactly once when called concurrently for the same domain", async () => {
    vi.resetModules();
    const repoRoot = process.env.SERAI_REPO_ROOT!;
    expect(repoRoot).toBeTruthy();
    const { ensureDomainModule, loadedDomainModules } = await import("../src/domain-modules.js");

    // A second registerXxxTools() call trips the SDK "already registered" throw, so six
    // concurrent settled calls resolving is itself the proof that register() ran once.
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => ensureDomainModule("memory"))
    );
    expect(results.map((result) => result.status)).toEqual(Array.from({ length: 6 }, () => "fulfilled"));
    expect(loadedDomainModules().filter((domain) => domain === "memory")).toEqual(["memory"]);

    // And a later sequential call is still a no-op rather than a re-registration.
    await expect(ensureDomainModule("memory")).resolves.toBeUndefined();
    expect(loadedDomainModules().filter((domain) => domain === "memory")).toEqual(["memory"]);
  });

  it("evicts and rethrows when a domain module cannot be imported, and stays retryable", async () => {
    vi.resetModules();
    const { ensureDomainModule, loadedDomainModules } = await import("../src/domain-modules.js");
    const missing = "not-a-real-domain" as Parameters<typeof ensureDomainModule>[0];

    await expect(ensureDomainModule(missing)).rejects.toThrow(/is not a function/);
    // Eviction is what makes the failure retryable rather than a permanently poisoned entry.
    await Promise.resolve();
    expect(loadedDomainModules()).not.toContain(missing);
    await expect(ensureDomainModule(missing)).rejects.toThrow(/is not a function/);
    expect(loadedDomainModules()).not.toContain(missing);
  });

  it("rejects concurrent callers of a failing domain without leaving it registered", async () => {
    vi.resetModules();
    const { ensureDomainModule, loadedDomainModules } = await import("../src/domain-modules.js");
    const missing = "still-not-a-domain" as Parameters<typeof ensureDomainModule>[0];

    const results = await Promise.allSettled([
      ensureDomainModule(missing),
      ensureDomainModule(missing),
      ensureDomainModule(missing)
    ]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);
    await Promise.resolve();
    expect(loadedDomainModules()).not.toContain(missing);
  });
});
