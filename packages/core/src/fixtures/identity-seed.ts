import type { ExtensionCatalogEntry, HubDataset } from "../types.js";

type IdentitySeed = Pick<
  HubDataset,
  | "workspaces"
  | "members"
  | "resourcePermissions"
  | "projects"
  | "actors"
  | "sessions"
  | "runs"
  | "runEvents"
  | "harnessProfiles"
  | "mcpConnections"
  | "integrations"
  | "sessionExtensionActivations"
  | "contextSources"
>;

export function buildIdentitySeed(now: string, nativeExtension: ExtensionCatalogEntry): IdentitySeed {
  return {
    workspaces: [
      {
        id: "ws_demo",
        ownerId: "user_avenox",
        slug: "northwind",
        name: "Northwind",
        defaultSharingMode: "private",
        settings: { allowHostExecution: true },
        createdAt: now
      }
    ],
    members: [
      {
        id: "member_owner",
        workspaceId: "ws_demo",
        userId: "user_avenox",
        role: "owner",
        status: "active",
        createdAt: now
      },
      {
        id: "member_observer",
        workspaceId: "ws_demo",
        userId: "user_reader",
        role: "viewer",
        status: "active",
        invitedBy: "user_avenox",
        createdAt: now
      },
      {
        id: "member_ayse",
        workspaceId: "ws_demo",
        userId: "user_ayse",
        role: "editor",
        status: "active",
        invitedBy: "user_avenox",
        createdAt: now
      }
    ],
    resourcePermissions: [
      {
        id: "perm_reader_skill_write",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        resourceType: "skill",
        resourceId: "skill_candidate_skeleton",
        userId: "user_reader",
        permission: "write",
        grantedBy: "user_avenox",
        createdAt: now
      }
    ],
    projects: [
      {
        id: "proj_serai",
        workspaceId: "ws_demo",
        ownerId: "user_avenox",
        slug: "serai",
        name: "Serai Agent Hub",
        about: "Serai is the neutral control plane around external agents: scoped context, memory, receipts, approvals, workflow state, and hub-routed tools.",
        createdAt: now
      },
      {
        id: "proj_avenoxos",
        workspaceId: "ws_demo",
        ownerId: "user_avenox",
        slug: "avenoxos",
        name: "AvenoxOS Vault Pattern",
        about: "AvenoxOS is the vault-local context-source pattern: raw notes become compiled, cited recall without leaking workspace secrets.",
        createdAt: now
      }
    ],
    actors: [
      {
        id: "agent_codex",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        ownerId: "user_avenox",
        surface: "codex",
        label: "Codex",
        runtimeFamily: "coding-agent",
        connectionMode: "cli",
        capabilities: ["context-read", "tool-routing", "receipt-write", "memory-write", "skill-forge", "approval-request", "heartbeat"],
        displayName: "Codex"
      },
      {
        id: "agent_claude_code",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        ownerId: "user_avenox",
        surface: "claude-code",
        label: "Claude Code",
        runtimeFamily: "coding-agent",
        connectionMode: "cli",
        capabilities: ["context-read", "tool-routing", "receipt-write", "memory-write", "skill-forge", "approval-request", "heartbeat"],
        displayName: "Claude Code"
      },
      {
        id: "agent_hermes",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        ownerId: "user_avenox",
        surface: "hermes",
        label: "Hermes",
        runtimeFamily: "automation-runtime",
        connectionMode: "hybrid",
        capabilities: ["context-read", "tool-routing", "receipt-write", "memory-write", "skill-forge", "approval-request", "heartbeat", "webhook-events"],
        displayName: "Hermes"
      },
      {
        id: "agent_openclaw",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        ownerId: "user_avenox",
        surface: "openclaw",
        label: "OpenClaw",
        runtimeFamily: "automation-runtime",
        connectionMode: "hybrid",
        capabilities: ["context-read", "tool-routing", "receipt-write", "memory-write", "skill-forge", "approval-request", "heartbeat", "webhook-events"],
        displayName: "OpenClaw"
      },
      {
        id: "agent_chatgpt_desktop",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        ownerId: "user_avenox",
        surface: "chatgpt-desktop",
        label: "ChatGPT Desktop",
        runtimeFamily: "desktop-agent",
        connectionMode: "mcp",
        capabilities: ["context-read", "tool-routing", "receipt-write", "memory-write", "skill-forge", "approval-request"],
        displayName: "ChatGPT Desktop"
      },
      {
        id: "agent_readonly",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        ownerId: "user_reader",
        surface: "cli",
        label: "CLI Agent",
        runtimeFamily: "generic-agent",
        connectionMode: "cli",
        capabilities: ["context-read", "tool-routing", "receipt-write"],
        displayName: "Read-only Agent"
      }
    ],
    sessions: [
      {
        id: "session_skeleton",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        actorId: "agent_codex",
        title: "V0 skeleton build",
        state: {
          phase: "architecture",
          next: "wire persistence after demo surfaces pass"
        },
        createdAt: now,
        updatedAt: now
      }
    ],
    runs: [
      {
        id: "run_approval_demo",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        sessionId: "session_skeleton",
        actorId: "agent_codex",
        surface: "codex",
        status: "waiting_approval",
        title: "Governed GitHub push",
        task: "Push the skeleton branch after verification.",
        safeSummary: { toolName: "github.push_branch", riskLevel: "write" },
        lastSequence: 1,
        startedAt: now,
        updatedAt: now
      }
    ],
    runEvents: [
      {
        id: "run_event_approval_required",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        runId: "run_approval_demo",
        sequence: 1,
        sessionId: "session_skeleton",
        actorId: "agent_codex",
        surface: "codex",
        eventType: "ApprovalRequired",
        status: "waiting_approval",
        title: "github.push_branch needs approval",
        safePayload: { toolName: "github.push_branch", riskLevel: "write" },
        risk: "write",
        sensitivity: "internal",
        toolName: "github.push_branch",
        approvalId: "approval_github_push",
        receiptId: "receipt_approval",
        occurredAt: now
      }
    ],
    harnessProfiles: [
      {
        id: "harness_project_agents",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        surface: "all",
        enabled: true,
        events: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "PreCompact"],
        rules: {
          requireHubForTools: true,
          requireReceipts: true,
          blockRawCredentials: true,
          enforcement: "binding",
          skillEveryNToolCalls: 2,
          skillActivationMode: "manual-review",
          skillReviewMode: "passive",
          preferSkillUpdates: true
        },
        createdAt: now,
        updatedAt: now
      },
      {
        id: "harness_global_mcp",
        workspaceId: "ws_demo",
        scope: "global",
        surface: "mcp",
        enabled: true,
        events: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "PreCompact"],
        rules: {
          requireHubForTools: true,
          requireReceipts: true,
          blockRawCredentials: true,
          enforcement: "binding",
          skillEveryNToolCalls: 8,
          skillActivationMode: "manual-review",
          skillReviewMode: "passive",
          preferSkillUpdates: true
        },
        createdAt: now,
        updatedAt: now
      }
    ],
    mcpConnections: [
      {
        id: "mcp_local_tools",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        ownerId: "user_avenox",
        scope: "project",
        name: "User MCP Gateway",
        transport: "stdio",
        endpoint: "mcp://local-tools",
        credentialRef: "vault://supabase/mcp/local",
        enabled: true,
        createdAt: now
      },
      {
        id: "mcp_ext_remote_degraded",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        ownerId: "agent_codex",
        scope: "project",
        name: "Remote MCP Streamable HTTP",
        transport: "http",
        endpoint: "https://mcp.example.test/mcp",
        credentialRef: "vault://supabase/mcp/remote-http",
        enabled: true,
        createdAt: now
      }
    ],
    integrations: [
      {
        id: "int_composio",
        workspaceId: "ws_demo",
        scope: "global",
        provider: "composio",
        appSlug: "composio",
        displayName: "Composio Marketplace Layer",
        providerConnectionId: "composio://apps/*",
        status: "connected",
        credentialRef: "vault://supabase/composio/demo",
        metadata: {
          role: "default SaaS connector substrate",
          catalogMode: "all-supported-composio-apps",
          agentExposure: "selected-imports-only",
          certifiedStarterPacks: {
            dev: ["github", "linear", "notion"],
            gtm: ["apollo", "smartlead", "hubspot"],
            knowledge: ["notion", "obsidian-docs", "drive-later"],
            ops: ["slack", "calendar-later"]
          }
        }
      },
      {
        id: "int_github",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        provider: "composio",
        appSlug: "github",
        displayName: "GitHub via Composio",
        providerConnectionId: "cmp_github_demo",
        status: "connected",
        credentialRef: "vault://supabase/github/demo"
      },
      {
        id: "int_local_mcp",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        provider: "mcp",
        appSlug: "local-tools",
        displayName: "User MCP Gateway",
        status: "connected",
        credentialRef: "vault://supabase/mcp/local"
      }
    ],
    sessionExtensionActivations: [
      {
        id: "ext_activation_native_diagnostics",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        installId: "ext_install_native",
        bindingId: "ext_binding_native_diagnostics",
        catalogEntryId: nativeExtension.id,
        toolId: "tool_ext_diagnostics",
        sessionId: "session_skeleton",
        actorId: "agent_codex",
        surface: "codex",
        readiness: {
          status: "ready",
          reason: "Extension is ready for bound project tools.",
          checkedAt: now,
          catalogEntryId: nativeExtension.id,
          installId: "ext_install_native",
          bindingId: "ext_binding_native_diagnostics",
          toolId: "tool_ext_diagnostics"
        },
        activatedAt: now
      }
    ],
    contextSources: [
      {
        id: "ctx_prd",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        type: "markdown-folder",
        name: "Serai PRD and ADRs",
        alias: "repo",
        rootUri: "file:///Users/x/Desktop/serai/docs",
        includeGlobs: ["**/*.md"],
        excludeGlobs: ["**/.env*", "**/.mcp.json", "**/node_modules/**"],
        indexStrategy: "watch",
        enabled: true,
        lastIndexedAt: now
      },
      {
        id: "ctx_avenoxos",
        workspaceId: "ws_demo",
        scope: "global",
        type: "obsidian-vault",
        name: "AvenoxOS Reference Pattern",
        rootUri: "file:///vault/AvenoxOS",
        alias: "avenoxos",
        launchCommand: "cd <vault>/AvenoxOS && cc",
        includeGlobs: ["**/*.md"],
        excludeGlobs: ["**/.mcp.json", "**/.env*", "**/.git/**"],
        indexStrategy: "manual",
        enabled: true,
        metadata: {
          note: "Reference pattern only; secrets redacted during ingest."
        }
      }
    ]
  };
}
