import {
  resolveHarnessProfiles,
  resolveTestingStage,
  updateHarnessProfileModeOnStore,
  type HubStore,
  type UUID
} from "@serai/core";

export interface HarnessProfileModeCommandInput {
  command: string;
  argv: readonly string[];
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  projectRoot: string;
  actorId: UUID;
  flags?: Record<string, unknown>;
  invalidateSessionStartMirror: (workspaceId: UUID, projectRoot: string) => boolean;
}

function positionalMode(argv: readonly string[]): string | undefined {
  return argv[1] && !argv[1].startsWith("--") ? String(argv[1]) : undefined;
}

function updateHarnessProfileRules(
  input: HarnessProfileModeCommandInput,
  rules: {
    skillsMode?: "hub-owned" | "advisory";
    skillActivationMode?: "autonomous" | "manual-review";
    externalMcpPosture?: "ask" | "deny-rewrite";
    testingStage?: {
      enabled?: boolean;
      label?: string;
      minNotesPerSession?: number;
      nudgeEveryNToolCalls?: number;
    };
  }
) {
  const result = updateHarnessProfileModeOnStore(input.runtimeStore, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    command: input.command as "skills-mode" | "skill-activation-mode" | "external-mcp-posture" | "testing-stage",
    rules
  });
  let mirrorInvalidated = false;
  try {
    mirrorInvalidated = input.invalidateSessionStartMirror(input.workspaceId, input.projectRoot);
  } catch {
    // The selected store already accepted the profile mutation and audit receipt; its normal
    // outer flush still decides durability. Report the surviving cache honestly without making
    // best-effort cleanup the authority of the write itself.
  }
  return {
    profiles: result.profiles.map((profile) => ({ profileId: profile.id, scope: profile.scope, surface: profile.surface, projectId: profile.projectId })),
    rules: result.rules,
    receiptId: result.receipt.id,
    resourceVersionIds: result.resourceVersions.map((version) => version.id),
    mirrorInvalidated
  };
}

export function handleHarnessProfileModeCommand(input: HarnessProfileModeCommandInput): unknown {
  const mode = positionalMode(input.argv);

  if (input.command === "skills-mode") {
    if (mode !== "hub-owned" && mode !== "advisory") {
      throw new Error("skills-mode requires hub-owned or advisory.");
    }
    const result = updateHarnessProfileRules(input, { skillsMode: mode });
    return { skillsMode: mode, ...result };
  }

  if (input.command === "skill-activation-mode") {
    if (mode !== "autonomous" && mode !== "manual-review") {
      throw new Error("skill-activation-mode requires autonomous or manual-review.");
    }
    const result = updateHarnessProfileRules(input, { skillActivationMode: mode });
    return { skillActivationMode: mode, ...result };
  }

  if (input.command === "external-mcp-posture") {
    if (mode !== "ask" && mode !== "deny-rewrite") {
      throw new Error("external-mcp-posture requires ask or deny-rewrite.");
    }
    const result = updateHarnessProfileRules(input, { externalMcpPosture: mode });
    return { externalMcpPosture: mode, ...result };
  }

  if (input.command === "testing-stage") {
    // `status` reads without mutating, so checking the posture never needs governance
    // privilege — an operator seat should be able to see whether the stage is on.
    if (mode === undefined || mode === "status") {
      const profile = resolveHarnessProfiles(input.runtimeStore.snapshot(), {
        workspaceId: input.workspaceId,
        projectId: input.projectId
      })[0];
      return { testingStage: resolveTestingStage({ profile }), profileId: profile?.id };
    }
    if (mode !== "on" && mode !== "off") {
      throw new Error("testing-stage requires on, off, or status.");
    }
    const enabled = mode === "on";
    const label = input.flags?.label === undefined ? undefined : String(input.flags.label);
    const minNotes = input.flags?.minNotes === undefined ? undefined : Number(input.flags.minNotes);
    const nudgeEvery = input.flags?.nudgeEvery === undefined ? undefined : Number(input.flags.nudgeEvery);
    if (minNotes !== undefined && (!Number.isFinite(minNotes) || minNotes < 0 || minNotes > 10)) {
      throw new Error("testing-stage --minNotes must be a number between 0 and 10.");
    }
    if (nudgeEvery !== undefined && (!Number.isFinite(nudgeEvery) || nudgeEvery < 1 || nudgeEvery > 100)) {
      throw new Error("testing-stage --nudgeEvery must be a number between 1 and 100.");
    }
    const result = updateHarnessProfileRules(input, {
      testingStage: {
        enabled,
        ...(label !== undefined ? { label } : {}),
        ...(minNotes !== undefined ? { minNotesPerSession: minNotes } : {}),
        ...(nudgeEvery !== undefined ? { nudgeEveryNToolCalls: nudgeEvery } : {})
      }
    });
    return {
      testingStage: resolveTestingStage({ profile: { rules: result.rules } }),
      ...result
    };
  }

  throw new Error(`Unsupported harness profile mode command: ${input.command}`);
}
