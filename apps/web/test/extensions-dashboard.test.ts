// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

const runtimeStoreOverride = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock("../lib/runtime-store", async () => {
  const actual = await vi.importActual<typeof import("../lib/runtime-store")>("../lib/runtime-store");
  return {
    ...actual,
    loadRuntimeStoreSnapshot: (...args: Parameters<typeof actual.loadRuntimeStoreSnapshot>) =>
      runtimeStoreOverride.current
        ? runtimeStoreOverride.current as Awaited<ReturnType<typeof actual.loadRuntimeStoreSnapshot>>
        : actual.loadRuntimeStoreSnapshot(...args)
  };
});

import { vi } from "vitest";
import { createDemoDataset, createExtensionCatalogEntry, createRuntimeStore } from "@serai/core";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolsPageClient } from "../app/app/tools/page-client";
import { getExtensionsDashboard } from "../lib/dao/extensions";
import { resetDbClientForTesting } from "../lib/db";
import { createTestQueryClient, renderWithHubProviders, seedDashboard } from "./helpers/render-with-hub-providers";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

describe("apps/web extensions dashboard", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
    runtimeStoreOverride.current = undefined;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
    runtimeStoreOverride.current = undefined;
  });

  it("derives installed, credential-blocked, degraded, and disabled readiness from runtime state", async () => {
    const dashboard = await getExtensionsDashboard();

    expect(dashboard.source).toBe("demo");
    expect(dashboard.stats.catalogEntries).toBeGreaterThanOrEqual(6);
    expect(dashboard.stats.installed).toBeGreaterThanOrEqual(4);
    expect(dashboard.readiness.map((item) => item.status)).toEqual(
      expect.arrayContaining(["ready", "needs_credentials", "degraded", "disabled"])
    );
    expect(dashboard.rows.find((row) => row.catalog.slug === "local-mcp-stdio")?.readiness[0]?.missingCredentialRefs).toEqual(["local-mcp-token"]);
    expect(dashboard.executorBackends["direct"].status).toBe("live");
    expect(dashboard.executorBackends["cloudflare-sandbox"].status).toBe("not_implemented");
  });

  it("counts only installs with a catalog row visible in the selected project", async () => {
    const dataset = createDemoDataset();
    dataset.extensionCatalog = [];
    dataset.extensionInstalls = [];
    const selectedProjectEntry = createExtensionCatalogEntry({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      sourceType: "manual",
      slug: "selected-project-reference",
      displayName: "Selected project reference",
      description: "Visible only in the selected project."
    });
    const siblingProjectEntry = createExtensionCatalogEntry({
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      sourceType: "manual",
      slug: "sibling-project-reference",
      displayName: "Sibling project reference",
      description: "Visible only in the sibling project."
    });
    dataset.extensionCatalog.push(selectedProjectEntry, siblingProjectEntry);
    const store = createRuntimeStore(dataset);
    const selectedInstall = store.installExtension({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      catalogEntryId: selectedProjectEntry.id
    });
    const siblingInstall = store.installExtension({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      catalogEntryId: siblingProjectEntry.id
    });
    expect(selectedInstall.resource?.catalogEntryId).toBe(selectedProjectEntry.id);
    expect(siblingInstall.resource?.catalogEntryId).toBe(siblingProjectEntry.id);
    runtimeStoreOverride.current = store;

    const dashboard = await getExtensionsDashboard({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    });

    expect(dashboard.rows.map((row) => row.catalog.id)).toEqual([selectedProjectEntry.id]);
    expect(dashboard.stats.installed).toBe(1);
    expect(dashboard.stats.installed).toBe(dashboard.rows.filter((row) => row.install !== undefined).length);
  });

  // RDM1001-36: the web process builds no Composio adapter, so its manifest never claims Composio
  // live, even when the web env carries a Composio key (or the enable flag).
  it.each([
    ["a Composio key", { SERAI_COMPOSIO_API_KEY: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-") }],
    ["a Composio key and the enable flag", { COMPOSIO_API_KEY: ["sk", "FAKE_TEST_TOKEN_yyyyyyyyyyyyyyyyyyyyy"].join("-"), SERAI_COMPOSIO_EXECUTION_ENABLED: "1" }]
  ])("reports Composio flagged_off with %s in the web env", async (_label, env) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    try {
      const dashboard = await getExtensionsDashboard();
      expect(dashboard.executorBackends.composio).toEqual({ status: "flagged_off", featureFlag: "SERAI_COMPOSIO_EXECUTION_ENABLED" });
      expect(dashboard.executorBackends.direct.status).toBe("live");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("renders the server page without mocked actions or local-only mutation drift", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-extensions-"));
    const storePath = join(tempDir, "events.jsonl");
    try {
      process.env.SERAI_STORE_PATH = storePath;
      const extensions = await getExtensionsDashboard();
      const client = createTestQueryClient();
      seedDashboard(client, "tools", {
        extensions,
        trustPresets: [
          {
            id: "preset_write",
            roleScope: "operator",
            actorScope: "Codex",
            surface: "codex",
            toolPattern: "github.*",
            riskLevel: "write",
            decision: "ask_before",
            expiresAt: "never",
            reason: "Write operations require review."
          }
        ]
      });
      const html = renderWithHubProviders(createElement(ToolsPageClient), { client });

      expect(html).toContain("Connector Control Plane");
      expect(html).toContain("needs_credentials");
      expect(html).toContain("degraded");
      expect(html).toContain("disabled");
      expect(html).toContain("Executor Backends");
      expect(html).toContain("cloudflare-sandbox");
      expect(html).toContain("not_implemented");
      expect(html).toContain("local-mcp");
      expect(html).toContain("live");
      // RDM1001-44: the MCP variant installs a catalog entry; it does not register a new MCP server.
      expect(html).toContain("Install MCP");
      expect(html).not.toContain("Register MCP");
      expect(html).toContain("Install Extension");
      // RDM1001-36: the card says whose process computed the status and where the live manifest is.
      expect(html).toContain("This status is computed");
      expect(html).toContain("in the web process");
      expect(html).toContain("hub_list_tools MCP tool");
      // A11: the absolute "Every extension …" claim was replaced by reach-qualified copy.
      expect(html).toContain("Hub-routed extensions share a policy-aware route");
      expect(html).not.toContain("toast");
      expect(existsSync(storePath)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
