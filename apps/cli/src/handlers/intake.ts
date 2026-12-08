import { CliInputError } from "../cli-problem.js";
import {
  isScratchpadNoteKind,
  isScratchpadNoteSeverity,
  type HubStore,
  type ScratchpadIntakeFace,
  type ScratchpadObservationInput,
  type UUID
} from "@serai/core";
import { handleHarnessReportCommand } from "./harness-report.js";
import { handleUnifiedIntakeObservationWithPersistence, resolveObservationContent } from "./scratchpad.js";
import type { CommandSurfaceResolution } from "../surface-resolution.js";

export interface IntakeCommandInput {
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  flushRuntimeStore: () => Promise<void>;
  surfaceResolution?: CommandSurfaceResolution;
}

function intakeFace(value: unknown): ScratchpadIntakeFace | "harness-report" {
  const face = value === undefined || value === null || value === "" ? "scratchpad" : String(value);
  if (face === "scratchpad" || face === "tool-issue" || face === "harness-report") return face;
  throw new CliInputError(`Unknown intake face "${face}". Expected one of: scratchpad, tool-issue, harness-report`);
}

function commaList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  return String(value).split(",").map((item) => item.trim()).filter(Boolean);
}

function optionalKind(value: unknown) {
  if (value === undefined || value === null || value === "") return undefined;
  if (isScratchpadNoteKind(value)) return value;
  throw new CliInputError(
    `Unknown scratchpad kind "${String(value)}". Expected one of: friction, bug, improvement, idea, praise`
  );
}

function optionalSeverity(value: unknown) {
  if (value === undefined || value === null || value === "") return undefined;
  if (isScratchpadNoteSeverity(value)) return value;
  throw new CliInputError(`Unknown scratchpad severity "${String(value)}". Expected one of: low, medium, high`);
}

/**
 * Top-level `hub intake` handler. The index.ts dispatch row is intentionally integration-owned;
 * this module remains independently unit-testable in its detached fleet lane.
 */
export async function handleIntakeCommandWithPersistence(input: IntakeCommandInput): Promise<unknown> {
  const content = await resolveObservationContent(input.flags, "intake");
  const resolvedFlags = { ...input.flags, content };
  const face = intakeFace(input.flags.face);
  if (face === "harness-report") {
    if (!input.actorId) {
      throw new Error("harness-report requires a bound agent identity; none resolved for --surface.");
    }
    return handleHarnessReportCommand({
      flags: resolvedFlags,
      runtimeStore: input.runtimeStore,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId
    });
  }

  if (!input.actorId) {
    throw new Error("intake requires a bound agent identity; none resolved for --surface.");
  }
  const observation: ScratchpadObservationInput = {
    body: content,
    kind: optionalKind(input.flags.kind),
    severity: optionalSeverity(input.flags.severity),
    area: input.flags.area ? String(input.flags.area) : undefined,
    title: input.flags.title ? String(input.flags.title) : undefined,
    toolName: input.flags.tool ? String(input.flags.tool) : undefined,
    labels: commaList(input.flags.labels),
    sessionId: input.flags.session ? String(input.flags.session) : undefined,
    idempotencyKey: input.flags.idempotencyKey ? String(input.flags.idempotencyKey) : undefined
  };

  return handleUnifiedIntakeObservationWithPersistence({
    argv: ["intake"],
    flags: resolvedFlags,
    runtimeStore: input.runtimeStore,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    flushRuntimeStore: input.flushRuntimeStore,
    surfaceResolution: input.surfaceResolution
  }, observation, face);
}
