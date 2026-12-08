import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  createRuntimeStore,
  getWorkspaceSecretOnStore,
  SECRET_NAME_RE,
  type AgentTemplateManifest
} from "@serai/core";
import type { AuthorizedWebActor } from "../lib/actor-auth";
import {
  assertTemplateInstallOwner,
  installPublishedTemplateWithCredentials,
  templateCredentialSecretName
} from "../lib/dao/template-install";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
const RAW_SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

function manifest(id: string, catalogEntrySlug = "github-composio"): AgentTemplateManifest {
  return {
    version: "serai.template.v1",
    id,
    templateVersion: "1.0.0",
    displayName: "Credential Pack",
    description: "Exercises the server-side credential wizard.",
    targetSurfaces: ["web"],
    connections: [{
      catalogEntrySlug,
      credentials: {
        provider: { prompt: true, key: "provider", label: "Provider token" }
      }
    }]
  };
}

function storeWithTemplate(id = "credential-pack", catalogEntrySlug?: string) {
  const store = createRuntimeStore(createDemoDataset());
  store.importAgentTemplate({
    ...SCOPE,
    actorId: "agent_codex",
    manifest: manifest(id, catalogEntrySlug),
    publish: true
  });
  return store;
}

afterEach(() => vi.unstubAllEnvs());

describe("template install web DAO", () => {
  it("generates stable bounded workspace-secret names", () => {
    const input = {
      ...SCOPE,
      templateSlug: `pack-${"x".repeat(160)}`,
      templateVersion: "1.0.0",
      slot: `provider-${"y".repeat(160)}`
    };
    const first = templateCredentialSecretName(input);
    expect(first).toBe(templateCredentialSecretName(input));
    expect(first.length).toBeLessThanOrEqual(128);
    expect(first).toMatch(SECRET_NAME_RE);
  });

  it("requires a verified owned owner seat", () => {
    const base = {
      viewer: { workspaceId: SCOPE.workspaceId, role: "editor" },
      actorId: "agent_codex",
      ownedSeatId: "agent_codex",
      source: "session"
    } as AuthorizedWebActor;
    expect(() => assertTemplateInstallOwner(base)).toThrow(/requires an owned owner seat/i);
    expect(() => assertTemplateInstallOwner({ ...base, viewer: { ...base.viewer, role: "owner" }, ownedSeatId: undefined }))
      .toThrow(/requires an owned owner seat/i);
    expect(assertTemplateInstallOwner({ ...base, viewer: { ...base.viewer, role: "owner" } })).toBe("agent_codex");
  });

  it.each([
    [undefined, /Missing credential slot: github-composio.provider/],
    [{ "github-composio.provider": "   " }, /must be a non-empty string/],
    [{ "github-composio.provider": RAW_SECRET, extra: "x" }, /Unexpected credential slot: extra/],
    [{ "github-composio.provider": "x".repeat(16 * 1024 + 1) }, /exceeds 16 KiB/]
  ])("rejects missing, empty, extra, and oversized credential input", async (credentials, message) => {
    const store = storeWithTemplate();
    const before = store.snapshot().encryptedPayloads.length;
    await expect(installPublishedTemplateWithCredentials(store, {
      scope: SCOPE,
      actorId: "agent_codex",
      slug: "credential-pack",
      credentials
    })).rejects.toThrow(message);
    expect(store.snapshot().encryptedPayloads).toHaveLength(before);
  });

  it("plans before vault writes and leaves no secret when dependencies block", async () => {
    const store = storeWithTemplate("blocked-pack", "missing-catalog-entry");
    const before = store.snapshot().encryptedPayloads.length;
    await expect(installPublishedTemplateWithCredentials(store, {
      scope: SCOPE,
      actorId: "agent_codex",
      slug: "blocked-pack",
      credentials: { "missing-catalog-entry.provider": RAW_SECRET }
    })).rejects.toThrow(/blocked by connection:missing-catalog-entry/);
    expect(store.snapshot().encryptedPayloads).toHaveLength(before);
  });

  it("vaults plaintext server-side, claims atomically, and returns only a safe install summary", async () => {
    const store = storeWithTemplate();
    const installAtomic = vi.fn(async (input: Parameters<typeof store.installAgentTemplate>[0]) =>
      store.installAgentTemplate(input));
    store.installAgentTemplateAtomic = installAtomic;
    const data = await installPublishedTemplateWithCredentials(store, {
      scope: SCOPE,
      actorId: "agent_codex",
      slug: "credential-pack",
      credentials: { "github-composio.provider": RAW_SECRET }
    });
    expect(installAtomic).toHaveBeenCalledOnce();
    const name = templateCredentialSecretName({
      ...SCOPE,
      templateSlug: "credential-pack",
      templateVersion: "1.0.0",
      slot: "github-composio.provider"
    });
    expect(getWorkspaceSecretOnStore(store, { ...SCOPE, name }).value).toBe(RAW_SECRET);
    expect(data).toMatchObject({
      status: "installed",
      alreadyInstalled: false,
      vaultedSlots: ["github-composio.provider"],
      template: { slug: "credential-pack", templateVersion: "1.0.0", versionNumber: 1 }
    });
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain(RAW_SECRET);
    expect(serialized).not.toContain("vault://");
    expect(serialized).not.toContain("resolvedResources");
  });
});
