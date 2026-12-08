import type { HubDataset } from "../types.js";

type SkillsSoulCrewSeed = Pick<
  HubDataset,
  | "skills"
  | "skillUsage"
  | "skillForgeObservations"
  | "skillForgeClusters"
  | "soulProfiles"
  | "soulEvents"
  | "seatProfiles"
  | "seatProfileEvents"
  | "seatTemplates"
  | "agentRegistrations"
>;

export function buildSkillsSoulCrew(now: string): SkillsSoulCrewSeed {
  return {
    skills: [
      {
        id: "skill_serai_agent_bootstrap",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        name: "serai-agent-bootstrap",
        description: "Start any Serai-governed agent session by fetching scoped context, evaluating hooks, routing tools through policy, recording receipts, and entering the skill-forge closeout loop.",
        triggerReason: "Every agent connection to the Serai hub needs a first-session operating contract.",
        status: "active",
        origin: "human",
        sourceReceiptIds: ["receipt_context"],
        evidence: {
          sourcePath: ".agents/skills/serai-agent-bootstrap/SKILL.md",
          surfaces: ["codex", "claude-code", "hermes", "flowly", "openclaw", "mcp"],
          requiredAt: "SessionStart"
        },
        draftManifest: {
          name: "serai-agent-bootstrap",
          source: {
            type: "local",
            uri: ".agents/skills/serai-agent-bootstrap"
          },
          compatibility: ["codex", "claude-code", "hermes", "flowly", "openclaw", "mcp"],
          requiredTools: ["hub_get_context", "hub_hook_event", "hub_record_receipt"]
        },
        draftContent:
          "Fetch context at session start, run pre/post tool hooks, keep secrets behind Serai, record receipts for meaningful work, write memory only for durable facts, and close with skill forge.",
        createdAt: now,
        updatedAt: now
      },
      {
        id: "skill_serai_skill_forge",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        name: "serai-skill-forge",
        description: "Create or update receipt-backed Serai skills from durable agent workflows, or record no_skill_reason when no reusable procedure was learned.",
        triggerReason: "Every meaningful Serai-governed session must either preserve reusable procedural memory or leave an auditable reason why it did not.",
        status: "active",
        origin: "human",
        sourceReceiptIds: ["receipt_context", "receipt_approval"],
        evidence: {
          sourcePath: ".agents/skills/serai-skill-forge/SKILL.md",
          generator: ".agents/skills/serai-skill-forge/scripts/create-serai-skill.mjs",
          requiredAt: "Stop"
        },
        draftManifest: {
          name: "serai-skill-forge",
          source: {
            type: "local",
            uri: ".agents/skills/serai-skill-forge"
          },
          compatibility: ["codex", "claude-code", "hermes", "flowly", "openclaw", "mcp"],
          requiredTools: ["hub_propose_skill", "hub_record_receipt"]
        },
        draftContent:
          "At closeout, create/update a skill candidate when durable workflow knowledge exists. If no skill is created, final receipt must include no_skill_reason.",
        createdAt: now,
        updatedAt: now
      },
      {
        id: "skill_candidate_skeleton",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        sessionId: "session_skeleton",
        actorId: "agent_codex",
        name: "repo skeleton completion",
        description: "Complete a multi-surface agent hub skeleton with docs, core, MCP, CLI, web, and schema gates.",
        triggerReason: "Repeated end-to-end skeleton setup across agent-first products.",
        status: "candidate",
        origin: "agent",
        sourceReceiptIds: ["receipt_context", "receipt_approval"],
        evidence: {
          observedTools: ["hub_get_context", "hub_request_approval"],
          verification: ["pnpm typecheck", "pnpm build"]
        },
        createdAt: now,
        updatedAt: now
      }
    ],
    skillUsage: [
      {
        id: "usage_skill_serai_agent_bootstrap",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        skillId: "skill_serai_agent_bootstrap",
        name: "serai-agent-bootstrap",
        origin: "human",
        lifecycleState: "pinned",
        agentCreated: false,
        pinned: true,
        viewCount: 42,
        useCount: 17,
        patchCount: 2,
        createdAt: now,
        updatedAt: "2026-05-17T12:20:00.000Z",
        lastUsedAt: "2026-05-17T12:20:00.000Z"
      },
      {
        id: "usage_skill_serai_skill_forge",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        skillId: "skill_serai_skill_forge",
        name: "serai-skill-forge",
        origin: "human",
        lifecycleState: "pinned",
        agentCreated: false,
        pinned: true,
        viewCount: 38,
        useCount: 15,
        patchCount: 3,
        createdAt: now,
        updatedAt: "2026-05-17T12:20:00.000Z",
        lastUsedAt: "2026-05-17T12:20:00.000Z"
      },
      {
        id: "usage_skill_candidate_skeleton",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        skillId: "skill_candidate_skeleton",
        name: "repo skeleton completion",
        origin: "agent",
        lifecycleState: "active",
        agentCreated: true,
        pinned: false,
        viewCount: 9,
        useCount: 3,
        patchCount: 1,
        createdAt: now,
        updatedAt: now,
        lastUsedAt: now
      }
    ],
    skillForgeObservations: [
      {
        id: "obs_forge_repeat_codex",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        actorId: "agent_codex",
        sessionId: "session_forge_repeat_a",
        surface: "codex",
        eventName: "PostToolUse",
        workflowFingerprint: "wf_repeat_verify_ship",
        summary: "Run focused tests, typecheck, build, then commit a scoped Serai fix.",
        signalKinds: ["tool-sequence"],
        sourceReceiptIds: ["receipt_context"],
        embedding: [1, 0, 0],
        createdAt: now,
        metadata: { fixture: "repeated-cluster" }
      },
      {
        id: "obs_forge_repeat_claude",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        actorId: "agent_claude_code",
        sessionId: "session_forge_repeat_b",
        surface: "claude-code",
        eventName: "PostToolUse",
        workflowFingerprint: "wf_repeat_verify_ship",
        summary: "Run focused tests, typecheck, build, then commit a scoped Serai fix.",
        signalKinds: ["tool-sequence"],
        sourceReceiptIds: ["receipt_approval"],
        embedding: [1, 0, 0],
        createdAt: now,
        metadata: { fixture: "repeated-cluster" }
      },
      {
        id: "obs_forge_repeat_codex_stop",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        actorId: "agent_codex",
        sessionId: "session_forge_repeat_b",
        surface: "codex",
        eventName: "Stop",
        workflowFingerprint: "wf_repeat_verify_ship",
        summary: "Run focused tests, typecheck, build, then commit a scoped Serai fix.",
        signalKinds: ["receipt-threshold"],
        sourceReceiptIds: ["receipt_context", "receipt_approval"],
        embedding: [1, 0, 0],
        createdAt: now,
        metadata: { fixture: "repeated-cluster" }
      },
      {
        id: "obs_forge_suppressed_single",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        actorId: "agent_hermes",
        sessionId: "session_forge_suppressed",
        surface: "hermes",
        eventName: "UserPromptSubmit",
        workflowFingerprint: "wf_single_prompt_note",
        summary: "One-off prompt wording note that should stay below the repeated-evidence bar.",
        signalKinds: ["workflow-correction"],
        sourceReceiptIds: [],
        embedding: [0, 1, 0],
        createdAt: now,
        metadata: { fixture: "suppressed-single" }
      },
      {
        id: "obs_forge_duplicate_one",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        actorId: "agent_codex",
        sessionId: "session_forge_duplicate_a",
        surface: "codex",
        eventName: "PostToolUse",
        workflowFingerprint: "wf_skill_forge_update",
        summary: "Update the loaded serai-skill-forge skill with a verified closeout procedure.",
        signalKinds: ["loaded-skill-used", "tool-sequence"],
        sourceReceiptIds: ["receipt_context"],
        embedding: [0, 0, 1],
        createdAt: now,
        metadata: { fixture: "duplicate-existing" }
      },
      {
        id: "obs_forge_duplicate_two",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        actorId: "agent_codex",
        sessionId: "session_forge_duplicate_b",
        surface: "codex",
        eventName: "PostToolUse",
        workflowFingerprint: "wf_skill_forge_update",
        summary: "Update the loaded serai-skill-forge skill with a verified closeout procedure.",
        signalKinds: ["loaded-skill-used", "tool-sequence"],
        sourceReceiptIds: ["receipt_approval"],
        embedding: [0, 0, 1],
        createdAt: now,
        metadata: { fixture: "duplicate-existing" }
      },
      {
        id: "obs_forge_duplicate_stop",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        actorId: "agent_codex",
        sessionId: "session_forge_duplicate_b",
        surface: "codex",
        eventName: "Stop",
        workflowFingerprint: "wf_skill_forge_update",
        summary: "Update the loaded serai-skill-forge skill with a verified closeout procedure.",
        signalKinds: ["receipt-threshold"],
        sourceReceiptIds: ["receipt_context", "receipt_approval"],
        embedding: [0, 0, 1],
        createdAt: now,
        metadata: { fixture: "duplicate-existing" }
      }
    ],
    skillForgeClusters: [
      {
        id: "cluster_forge_repeat",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        workflowFingerprint: "wf_repeat_verify_ship",
        observationIds: ["obs_forge_repeat_codex", "obs_forge_repeat_claude", "obs_forge_repeat_codex_stop"],
        observationCount: 3,
        sessionCount: 2,
        actorIds: ["agent_codex", "agent_claude_code"],
        signalKinds: ["tool-sequence", "receipt-threshold"],
        centroidEmbedding: [1, 0, 0],
        recommendedAction: "create-cross-actor-skill",
        confidence: 0.86,
        createdAt: now,
        updatedAt: now,
        metadata: {
          fixture: "repeated-cluster",
          crossActor: true,
          candidateSlug: "run-focused-tests-typecheck-build-then-commit"
        }
      },
      {
        id: "cluster_forge_duplicate",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        workflowFingerprint: "wf_skill_forge_update",
        observationIds: ["obs_forge_duplicate_one", "obs_forge_duplicate_two", "obs_forge_duplicate_stop"],
        observationCount: 3,
        sessionCount: 2,
        actorIds: ["agent_codex"],
        signalKinds: ["loaded-skill-used", "tool-sequence", "receipt-threshold"],
        centroidEmbedding: [0, 0, 1],
        recommendedAction: "update-existing-skill",
        recommendedSkillId: "skill_serai_skill_forge",
        confidence: 0.9,
        createdAt: now,
        updatedAt: now,
        metadata: {
          fixture: "duplicate-existing",
          crossActor: false,
          candidateSlug: "update-serai-skill-forge-closeout-procedure"
        }
      }
    ],
    soulProfiles: [
      {
        id: "soul_echo",
        workspaceId: "ws_demo",
        scope: "global",
        ownerId: "user_avenox",
        name: "Echo",
        summary: "Optional persona continuity for the demo workspace's agents: clear, concise, calm, practical, and honest.",
        body:
          "Use Echo as a shared voice across agent surfaces. Lead with the answer, keep status updates short, explain uncertainty plainly, and preserve the real agent identity underneath this profile.",
        status: "active",
        visibility: "workspace",
        injectionMode: "always",
        appliesToSurfaces: ["codex", "claude-code", "hermes", "flowly", "openclaw", "cursor", "chatgpt-desktop", "claude-desktop", "mcp", "cli", "skill"],
        toneTags: ["direct", "high-signal", "warm", "agent-first"],
        boundaries: [
          "Soul never overrides system, developer, user, policy, approval, or safety instructions.",
          "Soul is not factual memory, not a skill procedure, and not a credential store.",
          "Keep the real connected agent label visible in receipts and shared context."
        ],
        anchors: ["Answer first, then the detail.", "The person decides; the system keeps the record."],
        evolveFromMemory: true,
        sourceReceiptIds: ["receipt_context"],
        metadata: {
          importedFrom: "demo persona template",
          defaultForNewSessions: true,
          defaultForCompactionRecovery: true
        },
        createdAt: now,
        updatedAt: "2026-05-17T12:30:00.000Z"
      }
    ],
    soulEvents: [
      {
        id: "soul_event_echo_import",
        workspaceId: "ws_demo",
        scope: "global",
        ownerId: "user_avenox",
        profileId: "soul_echo",
        actorId: "agent_codex",
        eventType: "imported",
        summary: "Imported the demo persona template as an optional Serai persona profile.",
        body: "The profile is shared as persona continuity only. It does not replace memory, skills, receipts, or policy.",
        sourceReceiptIds: ["receipt_context"],
        createdAt: "2026-05-17T12:30:00.000Z"
      },
      {
        id: "soul_event_echo_compaction",
        workspaceId: "ws_demo",
        scope: "global",
        ownerId: "user_avenox",
        profileId: "soul_echo",
        actorId: "agent_hermes",
        eventType: "compaction",
        summary: "Marked Soul as useful after context compaction or fresh agent sessions.",
        body: "Agents should re-fetch the context bundle and apply soul.injection only when enabled for the lifecycle.",
        sourceReceiptIds: ["receipt_context"],
        createdAt: "2026-05-17T12:35:00.000Z"
      }
    ],
    seatProfiles: [
      {
        id: "seat_avenox",
        workspaceId: "ws_demo",
        scope: "global",
        memberId: "member_owner",
        ownerId: "user_avenox",
        preferredName: "Avenox",
        legalName: "Avenox",
        handle: "avenox",
        pronouns: "he/him",
        roleSummary: "Workspace owner · demo operator.",
        languages: ["en", "tr"],
        timezone: "UTC",
        briefing:
          "Prefers short answers with the decision first, then the reasoning. Flag risks early; skip filler. Northwind is the demo workspace for trying Serai end to end. Works mostly in TypeScript; comfortable with Next.js, Supabase, Composio, mem0.",
        toneTags: ["direct", "decision-first", "plain-language", "high-signal"],
        expertiseTags: ["typescript", "next.js", "supabase", "postgres", "agent-orchestration"],
        boundaries: [
          "Ask before pushing to a shared branch.",
          "Keep unrelated local changes out of a session's commit.",
          "Prefer the smallest change that fixes the reported issue."
        ],
        anchors: ["Answer first, then the detail.", "The hub keeps the record; the agent does the work."],
        status: "active",
        visibility: "workspace",
        injectionMode: "session-start",
        appliesToSurfaces: [],
        sourceReceiptIds: ["receipt_context"],
        metadata: {
          notes: "Default crew profile for the workspace owner."
        },
        createdAt: now,
        updatedAt: now
      },
      {
        id: "seat_ayse",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        memberId: "member_ayse",
        ownerId: "user_ayse",
        preferredName: "Ayşe",
        handle: "ayse",
        pronouns: "she/her",
        roleSummary: "Product lead · payments and approvals.",
        languages: ["en", "tr"],
        timezone: "UTC",
        briefing:
          "Prefers diffs over prose, structured checklists, and tight async loops. Explain trade-offs explicitly; avoid filler. Owns approvals UX and integration policy.",
        toneTags: ["structured", "terse", "explicit-tradeoffs"],
        expertiseTags: ["product", "approvals", "payments", "stripe", "policy"],
        boundaries: [
          "Do not assume access to vendor consoles; route SaaS actions through Composio.",
          "Never approve destructive actions in fly-by mode; require receipt + diff."
        ],
        anchors: ["Approvals are the trust boundary, not the friction."],
        status: "active",
        visibility: "project",
        injectionMode: "session-start",
        appliesToSurfaces: ["codex", "claude-code", "claude-desktop", "chatgpt-desktop"],
        sourceReceiptIds: [],
        metadata: {},
        createdAt: now,
        updatedAt: now
      }
    ],
    seatProfileEvents: [
      {
        id: "seat_event_avenox_imported",
        workspaceId: "ws_demo",
        scope: "global",
        ownerId: "user_avenox",
        profileId: "seat_avenox",
        actorId: "agent_codex",
        eventType: "imported",
        summary: "Imported the demo owner's briefing from the workspace template.",
        body: "Captured the direct tone, decision-first preference, and Northwind demo anchor.",
        sourceReceiptIds: ["receipt_context"],
        createdAt: "2026-05-17T12:40:00.000Z"
      },
      {
        id: "seat_event_avenox_reflection",
        workspaceId: "ws_demo",
        scope: "global",
        ownerId: "user_avenox",
        profileId: "seat_avenox",
        actorId: "agent_claude_code",
        eventType: "agent-reflection",
        summary: "Agent learned to keep unrelated local changes out of a commit.",
        body: "Locked as boundary after observed correction; awaiting human review.",
        sourceReceiptIds: ["receipt_context"],
        createdAt: "2026-05-18T18:00:00.000Z"
      },
      {
        id: "seat_event_ayse_created",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        ownerId: "user_ayse",
        profileId: "seat_ayse",
        actorId: "agent_codex",
        eventType: "created",
        summary: "Created Ayşe's project-scoped crew profile for the Serai Agent Hub project.",
        sourceReceiptIds: [],
        createdAt: now
      }
    ],
    // Owner-authored positions layered on top of the four built-in system templates
    // (administrator / contributor / operator / observer), which are merged in at
    // list time and need no seeding.
    seatTemplates: [
      {
        id: "tpl_support_agent",
        workspaceId: "ws_demo",
        scope: "global",
        key: "support-agent",
        label: "Support Agent",
        description: "Front-line operator. Keeps its own work private and never runs external or destructive tools.",
        source: "workspace",
        status: "active",
        baseRole: "operator",
        riskCeiling: "write",
        defaultAudience: "seat-private",
        capabilities: {
          canRegisterMcp: false,
          canEnableConnectors: false,
          canAddSkills: false,
          canApproveRequests: false,
          canManageMembers: false,
          canShareWorkspaceWide: false
        },
        toolDefaults: [
          { toolPattern: "*", riskLevel: "external", decision: "never_allow", reason: "External tools exceed the support position's write risk ceiling." },
          { toolPattern: "*", riskLevel: "destructive", decision: "never_allow", reason: "Destructive tools exceed the support position's write risk ceiling." }
        ],
        isDefault: false,
        createdBy: "user_avenox",
        createdAt: now,
        updatedAt: now,
        sourceReceiptIds: [],
        metadata: { seededBy: "fixtures" }
      },
      {
        id: "tpl_growth_lead",
        workspaceId: "ws_demo",
        scope: "global",
        key: "growth-lead",
        label: "Growth Lead",
        description: "Editor who ships project-shared work but cannot author skills; external tools stay approval-gated.",
        source: "workspace",
        status: "active",
        baseRole: "editor",
        riskCeiling: "external",
        defaultAudience: "project-shared",
        capabilities: {
          canRegisterMcp: false,
          canEnableConnectors: false,
          canAddSkills: false,
          canApproveRequests: false,
          canManageMembers: false,
          canShareWorkspaceWide: false
        },
        toolDefaults: [
          { toolPattern: "*", riskLevel: "external", decision: "ask_before", reason: "External tools require an approval gate for the growth position." },
          { toolPattern: "*", riskLevel: "destructive", decision: "never_allow", reason: "Destructive tools exceed the growth position's external risk ceiling." }
        ],
        isDefault: false,
        createdBy: "user_avenox",
        createdAt: now,
        updatedAt: now,
        sourceReceiptIds: [],
        metadata: { seededBy: "fixtures" }
      }
    ],
    agentRegistrations: [
      {
        id: "reg_codex_for_avenox",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        actorId: "agent_codex",
        seatProfileId: "seat_avenox",
        ownerId: "user_avenox",
        sessionId: "session_skeleton",
        boundBy: "user_avenox",
        boundAt: now,
        status: "active",
        sourceReceiptIds: ["receipt_context"],
        metadata: {
          reason: "Default binding for the owner during the v0 skeleton session."
        }
      },
      {
        id: "reg_claude_for_ayse",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        actorId: "agent_claude_code",
        seatProfileId: "seat_ayse",
        ownerId: "user_ayse",
        boundBy: "user_avenox",
        boundAt: now,
        status: "active",
        sourceReceiptIds: [],
        metadata: {
          reason: "Claude Code is reviewing approvals UX on behalf of Ayşe."
        }
      }
    ]
  };
}
