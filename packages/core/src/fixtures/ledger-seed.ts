import { hashReceipt } from "../receipt.js";
import type { HubDataset, ToolCallReceipt } from "../types.js";

type LedgerSeed = Pick<
  HubDataset,
  | "approvals"
  | "receipts"
  | "memories"
  | "memoryProviderConnections"
  | "memoryOffloadCandidates"
  | "facts"
  | "hookEvents"
  | "keyRecords"
  | "resourceVersions"
  | "checkpoints"
  | "agentEnrollments"
  | "resourceMarkings"
>;

function sequenceReceiptSeed(receipts: ToolCallReceipt[]): ToolCallReceipt[] {
  const heads = new Map<string, ToolCallReceipt>();
  return receipts.map((receipt) => {
    const key = JSON.stringify([
      receipt.workspaceId,
      receipt.projectId ?? null,
      receipt.actorId,
      receipt.sessionId ?? null
    ]);
    const prior = heads.get(key);
    const {
      receiptHash: _ignoredHash,
      sequence: _ignoredSequence,
      previousReceiptHash: _ignoredPreviousHash,
      ...unsequenced
    } = receipt;
    const hashable = {
      ...unsequenced,
      previousReceiptHash: prior?.receiptHash,
      sequence: (prior?.sequence ?? 0) + 1
    };
    const sequenced: ToolCallReceipt = {
      ...hashable,
      receiptHash: hashReceipt(hashable)
    };
    heads.set(key, sequenced);
    return sequenced;
  });
}

export function buildLedgerSeed(now: string): LedgerSeed {
  return {
    approvals: [
      {
        id: "approval_github_push",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        toolName: "github.push_branch",
        reason: "Ship the v0 skeleton branch after build passes.",
        details: "Push branch 'feature/ai-refactor' to northwind/serai.",
        riskLevel: "write",
        status: "pending",
        surface: "codex",
        runId: "run_approval_demo",
        requestReceiptId: "receipt_approval",
        requestHash: "demo_request_hash_approval",
        requestedAt: now,
        expiresAt: "2026-05-19T12:00:00.000Z"
      },
      {
        id: "approval_smartlead",
        workspaceId: "ws_demo",
        actorId: "agent_claude_code",
        toolName: "smartlead.create_campaign",
        reason: "External campaign creation must stay human-in-loop.",
        details: "Create campaign 'Serai Launch Q2' for 12,340 leads.",
        riskLevel: "external",
        status: "pending",
        surface: "claude-code",
        requestHash: "demo_request_hash_smartlead",
        requestedAt: now
      }
    ],
    receipts: sequenceReceiptSeed([
      {
        id: "receipt_context",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        toolName: "hub_get_context",
        riskLevel: "read",
        inputHash: "demo_input_hash_context",
        outputHash: "demo_output_hash_context",
        status: "executed",
        startedAt: now,
        completedAt: now,
        receiptHash: "demo_receipt_hash_context"
      },
      {
        id: "receipt_approval",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        toolName: "hub_request_approval",
        riskLevel: "write",
        inputHash: "demo_input_hash_approval",
        approvalId: "approval_github_push",
        requestHash: "demo_request_hash_approval",
        status: "blocked",
        startedAt: now,
        receiptHash: "demo_receipt_hash_approval"
      },
      {
        id: "receipt_mem0_bootstrap",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        toolName: "hub_bootstrap_mem0_agent",
        riskLevel: "write",
        inputHash: "demo_input_hash_mem0_bootstrap",
        outputHash: "demo_output_hash_mem0_bootstrap",
        status: "executed",
        startedAt: "2026-05-17T12:45:00.000Z",
        completedAt: "2026-05-17T12:45:00.000Z",
        receiptHash: "demo_receipt_hash_mem0_bootstrap",
        metadata: {
          credentialRef: "vault://mem0/ws_demo/agent_codex",
          rawKeyStored: false
        }
      },
      {
        id: "receipt_recipe_release_review",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        toolName: "hub_import_recipe",
        riskLevel: "write",
        inputHash: "demo_input_hash_recipe_release_review",
        outputHash: "demo_output_hash_recipe_release_review",
        status: "planned",
        startedAt: now,
        receiptHash: "demo_receipt_hash_recipe_release_review"
      }
    ]),
    memories: [
      {
        id: "memory_no_agent",
        workspaceId: "ws_demo",
        scope: "global",
        namespace: "product.scope",
        subject: "No proprietary agent",
        content: "Serai is a hub for external agents, not a foundation model or proprietary agent runtime.",
        source: "human",
        confidence: 1,
        createdAt: now
      },
      {
        id: "memory_surfaces",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "agent.surfaces",
        subject: "CLI plus skill for coding agents",
        content: "Codex, Claude Code, Hermes, and OpenClaw should primarily use CLI and skill exports; ChatGPT Desktop and Claude Desktop should use MCP.",
        source: "human",
        confidence: 0.95,
        createdAt: now
      },
      {
        id: "memory_integrations",
        workspaceId: "ws_demo",
        scope: "global",
        namespace: "integrations.strategy",
        subject: "Composio marketplace plus governed imports",
        content: "All supported Composio integrations should be available to browse and connect, but agents only receive selected actions after Serai imports, scopes, classifies, gates, and receipts them.",
        source: "human",
        confidence: 0.96,
        createdAt: now
      }
    ],
    memoryProviderConnections: [
      {
        id: "mem0_conn_codex",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        provider: "mem0",
        actorId: "agent_codex",
        ownerId: "user_avenox",
        agentCaller: "codex",
        credentialRef: "vault://mem0/ws_demo/agent_codex",
        keyPreview: "mem0_...demo",
        status: "owner-claim-pending",
        claimCommand: "mem0 init --email <owner-email>",
        lastSyncedAt: "2026-05-17T12:45:00.000Z",
        createdAt: "2026-05-17T12:45:00.000Z",
        updatedAt: "2026-05-17T12:45:00.000Z",
        metadata: {
          accountMode: "agent-generated",
          rawKeyVisibleToAgent: false,
          ownerClaim: "Owner can later claim the same mem0 account without losing agent-written memories."
        }
      }
    ],
    memoryOffloadCandidates: [
      {
        id: "mem0_offload_no_agent",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        ownerId: "user_avenox",
        providerConnectionId: "mem0_conn_codex",
        actorId: "agent_codex",
        namespace: "product.scope",
        subject: "No proprietary agent",
        content: "Serai is a hub for external agents, not a foundation model or proprietary agent runtime.",
        source: "agent-scan",
        confidence: 0.98,
        status: "offloaded",
        originPath: "docs/PRD.md",
        sourceReceiptIds: ["receipt_mem0_bootstrap"],
        createdAt: "2026-05-17T12:46:00.000Z"
      },
      {
        id: "mem0_offload_surfaces",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        ownerId: "user_avenox",
        providerConnectionId: "mem0_conn_codex",
        actorId: "agent_codex",
        namespace: "agent.surfaces",
        subject: "CLI plus skill for coding agents",
        content: "Codex, Claude Code, Hermes, and OpenClaw should primarily use CLI and skill exports; ChatGPT Desktop and Claude Desktop should use MCP.",
        source: "agent-scan",
        confidence: 0.96,
        status: "offloaded",
        originPath: "docs/PRD.md",
        sourceReceiptIds: ["receipt_mem0_bootstrap"],
        createdAt: "2026-05-17T12:47:00.000Z"
      }
    ],
    facts: [
      {
        id: "fact_workspace_scope",
        workspaceId: "ws_demo",
        scope: "global",
        entityType: "architecture",
        entityId: "scope-model",
        predicate: "uses",
        value: "workspace/project/global resource model",
        source: "human",
        confidence: 0.96,
        createdAt: now
      },
      {
        id: "fact_skill_forge",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        entityType: "subsystem",
        entityId: "skill-forge",
        predicate: "lifecycle",
        value: "candidate -> draft -> testing -> approved -> active",
        source: "human",
        confidence: 0.9,
        createdAt: now
      }
    ],
    hookEvents: [
      {
        id: "hook_session_start",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_skeleton",
        eventName: "SessionStart",
        decision: "allow",
        reason: "Agent received scoped context and hub policy before acting.",
        receiptId: "receipt_context",
        payloadHash: "demo_hook_payload_hash",
        createdAt: now
      }
    ],
    keyRecords: [
      {
        id: "key_workspace_demo",
        workspaceId: "ws_demo",
        scope: "global",
        keyScope: "workspace",
        provider: "local-dev",
        keyRef: "local-dev://ws_demo/global/key_workspace_demo",
        algorithm: "aes-256-gcm",
        status: "active",
        version: 1,
        createdAt: now
      },
      {
        id: "key_project_serai",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        keyScope: "project",
        provider: "local-dev",
        keyRef: "local-dev://ws_demo/proj_serai/key_project_serai",
        algorithm: "aes-256-gcm",
        status: "active",
        version: 1,
        createdAt: now
      },
      {
        id: "key_credentials_demo",
        workspaceId: "ws_demo",
        scope: "global",
        keyScope: "credential",
        provider: "local-dev",
        keyRef: "local-dev://ws_demo/global/key_credentials_demo",
        algorithm: "aes-256-gcm",
        status: "active",
        version: 1,
        createdAt: now
      }
    ],
    resourceVersions: [
      {
        id: "ver_memory_surfaces_v1",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        resourceKind: "memory",
        resourceId: "memory_surfaces",
        resourceName: "CLI plus skill for coding agents",
        version: 1,
        operation: "create",
        status: "superseded",
        actorId: "agent_codex",
        sourceReceiptIds: ["receipt_context"],
        contentHash: "hash_memory_surfaces_v1",
        snapshot: {
          namespace: "agent.surfaces",
          subject: "CLI plus skill for coding agents",
          content: "Codex and Claude Code use CLI plus skill exports; ChatGPT Desktop uses MCP."
        },
        changeSummary: "Initial agent surface memory before Hermes/OpenClaw hybrid mode.",
        createdAt: now
      },
      {
        id: "ver_memory_surfaces_v2",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        resourceKind: "memory",
        resourceId: "memory_surfaces",
        resourceName: "CLI plus skill for coding agents",
        version: 2,
        operation: "update",
        status: "active",
        actorId: "agent_codex",
        parentVersionId: "ver_memory_surfaces_v1",
        sourceReceiptIds: ["receipt_context"],
        contentHash: "hash_memory_surfaces_v2",
        previousContentHash: "hash_memory_surfaces_v1",
        snapshot: {
          namespace: "agent.surfaces",
          subject: "CLI plus skill for coding agents",
          content: "Codex, Claude Code, Hermes, and OpenClaw should primarily use CLI and skill exports; ChatGPT Desktop and Claude Desktop should use MCP."
        },
        changeSummary: "Added Hermes/OpenClaw and desktop MCP surface split.",
        createdAt: "2026-05-17T12:10:00.000Z"
      },
      {
        id: "ver_skill_bootstrap_v1",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        resourceKind: "skill",
        resourceId: "skill_serai_agent_bootstrap",
        resourceName: "serai-agent-bootstrap",
        version: 1,
        operation: "create",
        status: "superseded",
        actorId: "agent_codex",
        sourceReceiptIds: ["receipt_context"],
        contentHash: "hash_skill_bootstrap_v1",
        snapshot: {
          status: "active",
          requiredTools: ["hub_get_context", "hub_hook_event", "hub_record_receipt"]
        },
        changeSummary: "Initial bootstrap skill with context and hook ritual.",
        createdAt: now
      },
      {
        id: "ver_skill_bootstrap_v2",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        resourceKind: "skill",
        resourceId: "skill_serai_agent_bootstrap",
        resourceName: "serai-agent-bootstrap",
        version: 2,
        operation: "update",
        status: "active",
        actorId: "agent_codex",
        parentVersionId: "ver_skill_bootstrap_v1",
        sourceReceiptIds: ["receipt_context", "receipt_approval"],
        contentHash: "hash_skill_bootstrap_v2",
        previousContentHash: "hash_skill_bootstrap_v1",
        snapshot: {
          status: "active",
          requiredTools: ["hub_identify_agent", "hub_get_context", "hub_hook_event", "hub_record_receipt"],
          agentIdentityRequired: true
        },
        changeSummary: "Added mandatory agent identity and connectivity contract lookup.",
        createdAt: "2026-05-17T12:20:00.000Z"
      },
      {
        id: "ver_soul_echo_v1",
        workspaceId: "ws_demo",
        scope: "global",
        resourceKind: "soul-profile",
        resourceId: "soul_echo",
        resourceName: "Echo",
        version: 1,
        operation: "create",
        status: "active",
        actorId: "agent_codex",
        sourceReceiptIds: ["receipt_context"],
        contentHash: "hash_soul_echo_v1",
        snapshot: {
          name: "Echo",
          status: "active",
          visibility: "workspace",
          injectionMode: "always",
          appliesToSurfaces: ["codex", "claude-code", "hermes", "flowly", "openclaw", "cursor", "chatgpt-desktop", "claude-desktop", "mcp", "cli", "skill"]
        },
        changeSummary: "Registered optional Soul persona continuity for cross-agent session and compaction recovery.",
        createdAt: "2026-05-17T12:30:00.000Z"
      },
      {
        id: "ver_mem0_provider_codex_v1",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        resourceKind: "memory-provider",
        resourceId: "mem0_conn_codex",
        resourceName: "mem0 agent account for Codex",
        version: 1,
        operation: "create",
        status: "active",
        actorId: "agent_codex",
        sourceReceiptIds: ["receipt_mem0_bootstrap"],
        contentHash: "hash_mem0_provider_codex_v1",
        snapshot: {
          provider: "mem0",
          actorId: "agent_codex",
          credentialRef: "vault://mem0/ws_demo/agent_codex",
          status: "owner-claim-pending",
          rawKeyVisibleToAgent: false,
          claimCommand: "mem0 init --email <owner-email>"
        },
        changeSummary: "Registered mem0 as the MVP external memory provider with agent-generated key custody in Serai.",
        createdAt: "2026-05-17T12:45:00.000Z"
      },
      {
        id: "ver_context_prd_v1",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        resourceKind: "context-source",
        resourceId: "ctx_prd",
        resourceName: "Serai PRD and ADRs",
        version: 1,
        operation: "create",
        status: "active",
        actorId: "agent_codex",
        sourceReceiptIds: ["receipt_context"],
        contentHash: "hash_context_prd_v1",
        snapshot: {
          rootUri: "file:///Users/x/Desktop/serai/docs",
          includeGlobs: ["**/*.md"],
          excludeGlobs: ["**/.env*", "**/.mcp.json", "**/node_modules/**"]
        },
        changeSummary: "Project docs registered as the primary RAG source.",
        createdAt: now
      },
      {
        id: "ver_mcp_local_tools_v1",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        resourceKind: "mcp-connection",
        resourceId: "mcp_local_tools",
        resourceName: "User MCP Gateway",
        version: 1,
        operation: "create",
        status: "active",
        actorId: "agent_codex",
        sourceReceiptIds: ["receipt_context"],
        contentHash: "hash_mcp_local_tools_v1",
        snapshot: {
          transport: "stdio",
          endpoint: "mcp://local-tools",
          credentialRef: "vault://supabase/mcp/local",
          enabled: true
        },
        changeSummary: "Registered the user-supplied local MCP gateway.",
        createdAt: now
      },
      {
        id: "ver_integration_composio_v1",
        workspaceId: "ws_demo",
        scope: "global",
        resourceKind: "integration",
        resourceId: "int_composio",
        resourceName: "Composio Marketplace Layer",
        version: 1,
        operation: "create",
        status: "active",
        actorId: "agent_codex",
        sourceReceiptIds: ["receipt_context"],
        contentHash: "hash_integration_composio_v1",
        snapshot: {
          catalogMode: "all-supported-composio-apps",
          agentExposure: "selected-imports-only"
        },
        changeSummary: "Composio catalog available through governed imports.",
        createdAt: now
      },
      {
        id: "ver_tool_memory_write_v1",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        resourceKind: "tool",
        resourceId: "tool_memory_write",
        resourceName: "hub.record_memory",
        version: 1,
        operation: "create",
        status: "active",
        actorId: "agent_codex",
        sourceReceiptIds: ["receipt_context"],
        contentHash: "hash_tool_memory_write_v1",
        snapshot: {
          riskLevel: "write",
          requiresApproval: true,
          namespace: "hub"
        },
        changeSummary: "Memory writes are gated and receipt-backed.",
        createdAt: now
      },
      {
        id: "ver_workflow_skeleton_v1",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        resourceKind: "workflow-state",
        resourceId: "session_skeleton",
        resourceName: "V0 skeleton build",
        version: 1,
        operation: "create",
        status: "active",
        actorId: "agent_codex",
        sourceReceiptIds: ["receipt_context", "receipt_approval"],
        contentHash: "hash_workflow_skeleton_v1",
        snapshot: {
          phase: "architecture",
          next: "wire persistence after demo surfaces pass"
        },
        changeSummary: "Captured current skeleton workflow state.",
        createdAt: now
      }
    ],
    checkpoints: [
      {
        id: "checkpoint_v0_skeleton",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        name: "V0 skeleton stable",
        description: "Baseline checkpoint before agent identity and connector self-service expanded.",
        actorId: "agent_codex",
        status: "sealed",
        resourceKinds: ["memory", "skill", "context-source", "mcp-connection", "tool", "workflow-state"],
        versionIds: ["ver_memory_surfaces_v1", "ver_skill_bootstrap_v1", "ver_context_prd_v1", "ver_mcp_local_tools_v1", "ver_tool_memory_write_v1", "ver_workflow_skeleton_v1"],
        sourceReceiptIds: ["receipt_context"],
        checkpointHash: "hash_checkpoint_v0_skeleton",
        createdAt: now
      },
      {
        id: "checkpoint_agent_identity_contract",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        name: "Agent identity contract",
        description: "Checkpoint after canonical agent labels and connection contracts were added.",
        actorId: "agent_codex",
        status: "sealed",
        resourceKinds: ["memory", "skill", "context-source", "mcp-connection", "integration", "tool", "workflow-state"],
        versionIds: [
          "ver_memory_surfaces_v2",
          "ver_skill_bootstrap_v2",
          "ver_context_prd_v1",
          "ver_mcp_local_tools_v1",
          "ver_integration_composio_v1",
          "ver_tool_memory_write_v1",
          "ver_workflow_skeleton_v1"
        ],
        sourceReceiptIds: ["receipt_context", "receipt_approval"],
        checkpointHash: "hash_checkpoint_agent_identity_contract",
        previousCheckpointHash: "hash_checkpoint_v0_skeleton",
        createdAt: "2026-05-17T12:25:00.000Z"
      },
      {
        id: "checkpoint_soul_persona_layer",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        name: "Soul persona layer",
        description: "Checkpoint after optional Soul profiles became part of the agent context bundle.",
        actorId: "agent_codex",
        status: "sealed",
        resourceKinds: ["memory", "memory-provider", "skill", "soul-profile", "context-source", "mcp-connection", "integration", "tool", "workflow-state"],
        versionIds: [
          "ver_memory_surfaces_v2",
          "ver_mem0_provider_codex_v1",
          "ver_skill_bootstrap_v2",
          "ver_soul_echo_v1",
          "ver_context_prd_v1",
          "ver_mcp_local_tools_v1",
          "ver_integration_composio_v1",
          "ver_tool_memory_write_v1",
          "ver_workflow_skeleton_v1"
        ],
        sourceReceiptIds: ["receipt_context", "receipt_approval"],
        checkpointHash: "hash_checkpoint_soul_persona_layer",
        previousCheckpointHash: "hash_checkpoint_agent_identity_contract",
        createdAt: "2026-05-17T12:40:00.000Z"
      }
    ],
    agentEnrollments: [
      {
        id: "enroll_codex_demo",
        agentId: "agent_codex",
        tokenHash: "0000000000000000000000000000000000000000000000000000000000000000",
        tokenPreview: "…a1b2c3",
        status: "claimed",
        claimExpiresAt: now,
        claimedBy: "user_avenox",
        claimedWorkspaceId: "ws_demo",
        createdAt: now,
        claimedAt: now,
        lastUsedAt: now,
        metadata: { surface: "codex", connectedVia: "hub connect" }
      }
    ],
    resourceMarkings: [
      {
        // Explicit audience marking for the project-scoped surfaces memory.
        // Promotion now requires an explicit marking (no more implicit scope
        // synthesis), so make explicit what the legacy scope used to imply:
        // a project-scoped memory reads as project-shared. Owner/admin seats can
        // promote it to workspace-shared; viewer seats are blocked by policy.
        id: "marking_memory_surfaces",
        workspaceId: "ws_demo",
        resourceKind: "memory",
        resourceId: "memory_surfaces",
        audience: "project-shared",
        projectId: "proj_serai",
        createdBy: "user_avenox",
        createdAt: now,
        updatedAt: now
      }
    ]
  };
}
