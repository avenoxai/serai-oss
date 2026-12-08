import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubScopeProvider } from "../../components/app-shell/hub-scope-context";
import { CrewPageClient } from "../../app/app/crew/page-client";
import { RecipesPageClient } from "../../app/app/recipes/page-client";
import { SkillsPageClient } from "../../app/app/skills/page-client";
import { SoulPageClient } from "../../app/app/soul/page-client";
import { ToolsPageClient } from "../../app/app/tools/page-client";
import { createHubQueryClient } from "../../lib/query/client";
import { hubKeys, type DashboardDomain } from "../../lib/query/keys";
import type { DashboardEnvelope } from "../../lib/query/types";

const scope = { workspaceId: "ws-capabilities", projectId: "proj-capabilities" };

function envelope<T>(domain: DashboardDomain, data: T): DashboardEnvelope<T> {
  return {
    data,
    meta: {
      generatedAt: "2026-06-12T12:00:00.000Z",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    }
  };
}

function renderCached<T>(domain: DashboardDomain, data: T, node: ReactElement): string {
  const queryClient = createHubQueryClient();
  queryClient.setQueryData(hubKeys.dashboard(scope, domain), envelope(domain, data));
  const html = renderToString(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(
        HubScopeProvider,
        {
          defaultWorkspaceId: scope.workspaceId,
          defaultProjectId: scope.projectId,
          workspaceIds: [scope.workspaceId],
          children: node
        }
      )
    )
  );
  queryClient.clear();
  return html;
}

const skillDashboard = {
  workspaceId: scope.workspaceId,
  projectId: scope.projectId,
  workspaceName: "Capability Workspace",
  projectName: "Capability Project",
  source: "demo",
  stats: [{ label: "Active", value: "1", detail: "ready" }],
  skills: [
    {
      id: "skill_release_review",
      name: "Release Review",
      description: "Review releases before deploy.",
      status: "active",
      origin: "human",
      confidence: 1,
      action: "record-no-skill",
      targetSkill: "serai-release",
      receipts: ["receipt-1"],
      signals: ["signal-1"],
      supportFiles: [],
      lifecycle: [{ label: "Observed", status: "complete" }]
    }
  ],
  rules: ["Receipts before promotion."],
  forgeClusters: [],
  skillImprovements: [],
  curationActions: []
};

const soulDashboard = {
  source: "demo",
  profiles: [
    {
      id: "soul_echo",
      name: "Echo",
      summary: "Operational continuity profile.",
      status: "active",
      scope: "workspace",
      visibility: "private",
      injectionMode: "session-start",
      toneTags: ["direct"],
      appliesTo: ["codex"],
      updatedMinAgo: 0
    }
  ],
  events: [{ id: "soul_evt_1", type: "evolved", actor: "Echo", summary: "Tightened voice.", ageMinAgo: 3 }],
  stats: [{ label: "Profiles", value: "1", detail: "active" }],
  policy: ["Soul never outranks operator instructions."]
};

const crewDashboard = {
  source: "demo",
  profiles: [
    {
      id: "crew_avenox",
      preferredName: "Avenox",
      handle: "avenox",
      pronouns: "",
      roleSummary: "Operator",
      briefingPreview: "Build the hub.",
      status: "active",
      scope: "workspace",
      visibility: "private",
      injectionMode: "session-start",
      languages: ["en", "tr"],
      timezone: "Europe/Istanbul",
      toneTags: ["direct"],
      expertiseTags: ["crypto"],
      appliesTo: ["codex"],
      updatedMinAgo: 2
    }
  ],
  registrations: [
    {
      id: "reg_1",
      agentLabel: "Codex",
      seatPreferredName: "Avenox",
      seatProfileId: "crew_avenox",
      status: "active",
      boundByLabel: "owner",
      ageMinAgo: 1
    }
  ],
  events: [{ id: "crew_evt_1", type: "updated", actor: "Echo", profile: "Avenox", summary: "Refreshed.", ageMinAgo: 1 }],
  stats: [{ label: "Profiles", value: "1", detail: "active" }],
  contextStack: [{ kind: "workspace", label: "Capability Workspace", enabled: true }],
  policy: ["Crew profile is scoped."]
};

const recipesDashboard = {
  source: "demo",
  stats: { recipes: 1, published: 1, blocked: 0, approvals: 1 },
  rows: [
    {
      recipe: {
        id: "recipe_release_review",
        slug: "release-review",
        title: "Release Review",
        purpose: "Plan a governed release review.",
        status: "published"
      },
      version: {
        versionNumber: 1,
        manifestHash: "abcdef123456",
        manifest: {
          requiredTools: [{ name: "github" }],
          requiredConnectors: [{ provider: "github", appSlug: "github" }],
          requiredSkills: ["serai-delegation"]
        }
      },
      readiness: { status: "ready", checks: [{ ref: "github", status: "ready" }] },
      recentPlans: [{ id: "plan_1", status: "planned", runId: "run_123456789" }]
    }
  ]
};

const toolsDashboard = {
  extensions: {
    source: "demo",
    stats: {
      catalogEntries: 1,
      installed: 1,
      boundTools: 1,
      activeTools: 1,
      needsCredentials: 0,
      disabled: 0
    },
    rows: [
      {
        catalog: {
          id: "catalog_github",
          displayName: "GitHub",
          sourceType: "native",
          provider: "github",
          description: "GitHub connector",
          tools: [{ slug: "github.push", name: "Push Branch", riskLevel: "write" }]
        },
        install: { id: "install_github", status: "ready" },
        bindings: [{ id: "binding_1", toolId: "tool_github_push", catalogEntryId: "catalog_github" }],
        tools: [{ id: "tool_github_push", slug: "github.push", name: "Push Branch", riskLevel: "write" }],
        activations: [{ id: "activation_1" }],
        readiness: [{ status: "ready", reason: "Credentials valid." }]
      }
    ],
    tools: [
      {
        id: "tool_github_push",
        name: "Push Branch",
        namespace: "github",
        provider: "github",
        scope: "project",
        riskLevel: "write",
        status: "active"
      }
    ],
    readiness: [
      {
        status: "ready",
        installId: "install_github",
        bindingId: "binding_1",
        toolId: "tool_github_push",
        reason: "Credentials valid."
      }
    ],
    executorBackends: {
      direct: { status: "live" },
      composio: { status: "live" },
      "local-mcp": { status: "flagged_off", featureFlag: "SERAI_LOCAL_MCP_ENABLED" }
    }
  },
  trustPresets: [
    {
      id: "preset_operator_write",
      roleScope: "operator",
      actorScope: "agent_codex",
      surface: "codex",
      toolPattern: "github.*",
      riskLevel: "write",
      decision: "ask_before",
      expiresAt: "never",
      reason: "Write operations need approval."
    }
  ],
  operatingMode: {
    workspace: { scope: "workspace", mode: "standard", implicit: true },
    project: null
  }
};

const yoloOperatingMode = {
  workspace: {
    scope: "workspace",
    mode: "yolo",
    implicit: false,
    enforcement: "advisory",
    expiredOut: false,
    soonestExpiresAt: "2999-01-01T00:00:00.000Z",
    surfaceCoverage: { allSurfaces: false, surfaces: ["codex"] },
    seatTargeted: [
      {
        actorId: "agent_codex",
        actorLabel: "Codex",
        surface: "codex",
        riskLevel: "destructive",
        decision: "never_allow",
        expiresAt: null,
        expired: false
      }
    ],
    presets: [
      { riskLevel: "read", decision: "always_allow", surface: "codex", expiresAt: "2999-01-01T00:00:00.000Z", expired: false },
      { riskLevel: "write", decision: "always_allow", surface: "codex", expiresAt: "2999-01-01T00:00:00.000Z", expired: false }
    ]
  },
  project: { scope: "project", mode: "standard", implicit: true }
};

const yoloToolsDashboard = { ...toolsDashboard, operatingMode: yoloOperatingMode };

describe("capability page clients", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders skills from the cached dashboard envelope", () => {
    const html = renderCached("skills", skillDashboard, createElement(SkillsPageClient));
    expect(html).toContain("Skill Forge");
    expect(html).toContain("Release Review");
    expect(html).toContain("Receipts before promotion.");
  });

  it("renders soul from the cached dashboard envelope", () => {
    const html = renderCached("soul", soulDashboard, createElement(SoulPageClient));
    expect(html).toContain("Soul");
    expect(html).toContain("Echo");
    expect(html).toContain("Operational continuity profile.");
    expect(html).toContain("Agent Soul");
    expect(html).toContain("CLI only");
    expect(html).not.toContain("New Profile");
  });

  it("renders crew from the cached dashboard envelope", () => {
    const html = renderCached("crew", crewDashboard, createElement(CrewPageClient));
    expect(html).toContain("Crew");
    expect(html).toContain("Avenox");
    expect(html).toContain("Active Agent Registrations");
    expect(html).toContain("hub seat-profile --help");
    expect(html).not.toContain("New Crew Profile");
  });

  it("renders actionable CLI guidance for empty Soul and Crew collections", () => {
    const soulHtml = renderCached("soul", { ...soulDashboard, profiles: [], events: [] }, createElement(SoulPageClient));
    const crewHtml = renderCached(
      "crew",
      { ...crewDashboard, profiles: [], registrations: [], events: [] },
      createElement(CrewPageClient)
    );

    expect(soulHtml).toContain("No Soul profiles yet");
    expect(soulHtml).toContain("Profile creation is currently available through the CLI command above.");
    expect(crewHtml).toContain("No Crew profiles yet");
    expect(crewHtml).toContain("hub bind-agent --help");
    expect(crewHtml).toContain("No Crew evolution events have been recorded.");
  });

  it("renders tools from the cached dashboard envelope", () => {
    const html = renderCached("tools", toolsDashboard, createElement(ToolsPageClient));
    expect(html).toContain("Connector Control Plane");
    expect(html).toContain("GitHub connector");
    expect(html).toContain("Trust Matrix");
  });

  it("renders the implicit-standard operating mode panel (hub defaults)", () => {
    const html = renderCached("tools", toolsDashboard, createElement(ToolsPageClient));
    expect(html).toContain("Operating Mode");
    expect(html).toContain("Standard");
    expect(html).toContain("implicit — hub defaults");
    // No mode set means no advisory/expiry chrome.
    expect(html).not.toContain("expired — reverted to defaults");
  });

  it("renders the yolo operating mode panel loud, with enforcement, surfaces, and seat overrides", () => {
    const html = renderCached("tools", yoloToolsDashboard, createElement(ToolsPageClient));
    expect(html).toContain("Operating Mode");
    expect(html).toContain("YOLO");
    // Advisory posture ("gates off") is surfaced.
    expect(html).toContain("advisory");
    // Explicit surface coverage lists the surface.
    expect(html).toContain("codex");
    // Seat-targeted override is listed separately.
    expect(html).toContain("Seat overrides:");
    expect(html).toContain("Codex");
    // The project scope has no mode -> still implicit standard alongside the loud workspace card.
    expect(html).toContain("Project");
  });

  it("enables the Install Extension + Install MCP buttons when catalog entries are uninstalled (E2.A3)", () => {
    const installableTools = {
      extensions: {
        source: "demo",
        actorId: "agent_codex",
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        stats: { catalogEntries: 2, installed: 0, boundTools: 0, activeTools: 0, needsCredentials: 0, disabled: 0 },
        rows: [
          {
            catalog: { id: "cat_native", displayName: "Serai Native", sourceType: "native", provider: "native", description: "Native tools", tools: [], credentialRequirements: [] },
            bindings: [], tools: [], activations: [], readiness: []
          },
          {
            catalog: { id: "cat_mcp", displayName: "Local MCP", sourceType: "mcp-stdio", provider: "mcp", description: "Local MCP", tools: [], credentialRequirements: [{ key: "token", label: "Token", required: true }] },
            bindings: [], tools: [], activations: [], readiness: []
          }
        ],
        tools: [],
        readiness: [],
        executorBackends: { direct: { status: "live" }, composio: { status: "live" }, "local-mcp": { status: "live" } }
      },
      trustPresets: []
    };
    const html = renderCached("tools", installableTools, createElement(ToolsPageClient));
    expect(html).toContain("Install Extension");
    expect(html).toContain("Install MCP");
    expect(html).not.toContain("Register MCP");
    // The enabled title (action hint) renders; the empty-state disabled title does not.
    expect(html).toContain("Install a catalog extension at workspace scope");
    expect(html).not.toContain("Every catalog entry is already installed.");
  });

  it("renders recipes from the cached dashboard envelope", () => {
    const html = renderCached("recipes", recipesDashboard, createElement(RecipesPageClient));
    expect(html).toContain("Recipes");
    expect(html).toContain("Release Review");
    expect(html).toContain("release-review");
  });

  it("renders an empty state for an empty scope instead of an infinite skeleton or a malformed dashboard URL", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const queryClient = createHubQueryClient();
    const html = renderToString(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          HubScopeProvider,
          {
            defaultWorkspaceId: null,
            defaultProjectId: null,
            workspaceIds: [],
            children: createElement(SkillsPageClient)
          }
        )
      )
    );

    // A zero-workspace account disables the query (it would otherwise hang isPending forever), so
    // the page must short-circuit to an empty state — never a perpetual skeleton — and never fetch.
    expect(html).toContain("Workspace scope is required.");
    expect(fetchMock).not.toHaveBeenCalled();
    queryClient.clear();
  });
});
