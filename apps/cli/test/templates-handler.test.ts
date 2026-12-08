import { afterEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleTemplatesCommand } from "../src/handlers/templates.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const NOW = "2026-07-05T03:25:00.000Z";

function templateManifest(templateVersion: string) {
  return {
    version: "serai.template.v1",
    id: "handler-template",
    templateVersion,
    displayName: "Handler Template",
    description: "Focused handler template test.",
    targetSurfaces: ["codex", "cli"],
    soul: {
      name: "Handler Template Soul",
      summary: "Focused template soul.",
      body: "Be direct and audit-friendly."
    },
    goal: { name: "Handler Template Goal" },
    recipes: [
      {
        inline: {
          version: "serai.recipe.v1",
          title: "Handler Template Recipe",
          description: "Inline recipe for the handler template.",
          purpose: "Prove template install and upgrade wiring.",
          params: [],
          requiredTools: [{ name: "hub.get_context", required: true }],
          approvalPolicy: { mode: "inherit" },
          receiptPolicy: { mode: "standard", required: true },
          retryPolicy: { maxAttempts: 1 },
          targetSurfaces: ["codex", "cli"],
          steps: [{ id: "load", title: "Load context", type: "context" }]
        }
      }
    ],
    schedules: [
      {
        name: "Handler Template Schedule",
        targetKind: "recipe",
        targetRef: "handler-template-recipe",
        intervalMinutes: 60
      }
    ]
  };
}

function run(store: InMemoryHubStore, command: string, flags: Record<string, unknown> = {}, actorId = ACTOR) {
  return handleTemplatesCommand({
    command,
    flags: { surface: "codex", ...flags },
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId
  });
}

describe("handleTemplatesCommand", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["json", "yaml"] as const)("preserves validation and %s export output for both command aliases", (format) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = {
      version: "serai.template.v1",
      id: "projection-pin",
      templateVersion: "1.0.0",
      displayName: "Projection Pin",
      description: "Pins the public template projection."
    };
    const projection = format === "json"
      ? `${JSON.stringify(manifest, null, 2)}\n`
      : [
        "version: serai.template.v1",
        "id: projection-pin",
        "templateVersion: 1.0.0",
        "displayName: Projection Pin",
        "description: Pins the public template projection.",
        ""
      ].join("\n");

    run(store, "templates:import", { content: JSON.stringify(manifest), publish: true });

    for (const command of ["templates-export", "templates:export"]) {
      expect(run(store, command, { slug: manifest.id, format })).toEqual({ format, projection });
    }
    for (const command of ["templates-validate", "templates:validate"]) {
      expect(run(store, command, { content: projection, format })).toEqual({ valid: true, errors: [], manifest });
    }
  });

  it("installs, upgrades to a newer version, and uninstalls a template", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = JSON.stringify(templateManifest("1.0.0"));

    expect(run(store, "templates:validate", { content: v1 })).toMatchObject({ valid: true });

    const imported1 = run(store, "templates:import", { content: v1, publish: true }) as {
      template: { slug: string };
      version: { id: string; versionNumber: number; status: string };
      receipt: { toolName: string };
    };
    expect(imported1.template.slug).toBe("handler-template");
    expect(imported1.version).toMatchObject({ versionNumber: 1, status: "published" });
    expect(imported1.receipt.toolName).toBe("hub_import_agent_template");

    const installed1 = run(store, "templates:install", { slug: "handler-template" }) as {
      install: { status: string; templateVersionId: string };
      failedStep?: unknown;
      receipt: { toolName: string };
    };
    expect(installed1.install).toMatchObject({
      status: "installed",
      templateVersionId: imported1.version.id
    });
    expect(installed1.failedStep).toBeUndefined();
    expect(installed1.receipt.toolName).toBe("hub_install_agent_template");

    const v2 = JSON.stringify(templateManifest("1.1.0"));
    const imported2 = run(store, "templates:import", { content: v2, publish: true }) as {
      template: { slug: string };
      version: { id: string; versionNumber: number; status: string };
    };
    expect(imported2.template.slug).toBe("handler-template");
    expect(imported2.version).toMatchObject({ versionNumber: 2, status: "published" });

    const upgraded = run(store, "templates:upgrade", { slug: "handler-template" }) as {
      install: { status: string; templateVersionId: string };
      alreadyInstalled?: boolean;
      failedStep?: unknown;
    };
    expect(upgraded.install).toMatchObject({
      status: "installed",
      templateVersionId: imported2.version.id
    });
    expect(upgraded.install.templateVersionId).not.toBe(installed1.install.templateVersionId);
    expect(upgraded.alreadyInstalled).toBe(false);
    expect(upgraded.failedStep).toBeUndefined();

    const uninstalled = run(store, "templates:uninstall", { slug: "handler-template" }) as {
      install: { status: string; templateVersionId: string };
      receipt: { toolName: string };
    };
    expect(uninstalled.install).toMatchObject({
      status: "uninstalled",
      templateVersionId: imported2.version.id
    });
    expect(uninstalled.receipt.toolName).toBe("hub_uninstall_agent_template");

    const status = run(store, "templates:status", { slug: "handler-template" }) as {
      status: string;
      install?: { status: string };
    };
    expect(status).toMatchObject({ status: "uninstalled", install: { status: "uninstalled" } });
  });

  it("redacts another seat's private document ids from show and status", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_editor",
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: "user_ayse",
      surface: "codex",
      label: "Editor Agent",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["context-read"],
      displayName: "Editor Agent"
    });
    const store = new InMemoryHubStore(dataset);
    const manifest = {
      version: "serai.template.v1",
      id: "private-runbook-template",
      templateVersion: "1.0.0",
      displayName: "Private Runbook Template",
      description: "A focused private-document projection fixture.",
      targetSurfaces: ["codex"],
      documents: [{
        path: "runbooks/private.md",
        title: "Private runbook",
        content: "# Private runbook\n"
      }]
    };

    run(store, "templates:import", { content: JSON.stringify(manifest), publish: true });
    const installed = run(store, "templates:install", { slug: "private-runbook-template" }) as {
      install: { resolvedResources: { documentIds?: string[] } };
    };
    const privateDocumentId = installed.install.resolvedResources.documentIds?.[0] as string;

    const shown = run(store, "templates:show", { slug: "private-runbook-template" }, "agent_editor");
    const status = run(store, "templates:status", { slug: "private-runbook-template" }, "agent_editor");

    expect(JSON.stringify(shown)).not.toContain(privateDocumentId);
    expect(JSON.stringify(status)).not.toContain(privateDocumentId);
    expect(store.snapshot().agentTemplateInstalls[0]?.resolvedResources.documentIds).toContain(privateDocumentId);
  });
});
