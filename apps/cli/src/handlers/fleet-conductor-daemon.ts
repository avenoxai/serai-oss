import { readFileSync } from "node:fs";
import { parseConductorPolicy, replayConductorJournal, type HubStore, type UUID } from "@serai/core";
import { runFleetConductor } from "../fleet-conductor.js";
import {
  conductorPathsForManifest,
  readConductorJournalLines,
  readConductorProgramRun
} from "../fleet-conductor-contract.js";
import { readFleetManifest } from "../fleet-supervisor.js";

export interface ConductorDaemonCommandInput {
  flags: Record<string, unknown>;
  runtimeStore: HubStore & {
    flush?(): Promise<void>;
    refresh?(input?: { workspaceId?: string; projectId?: string }, opts?: unknown): Promise<unknown>;
  };
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  refreshRuntimeStoreForPoll: (
    input: { workspaceId?: string; projectId?: string; runId?: string; sinceSequence?: number }
  ) => Promise<void>;
}

function readPolicy(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

/**
 * Resume must not silently downgrade the declared policy to defaults: the
 * journal meta carries what the fleet was launched with (answer table, respawn
 * caps, silence timeouts). An explicit --policy still wins. Live-observed
 * failure without the meta fallback: a resumed daemon lost
 * silenceTimeoutMinutes and a wedged-but-alive lane ran invisible for hours.
 */
export function resolveConductorDaemonPolicy(input: {
  policyFlag: unknown;
  resume: boolean;
  journalLines: readonly string[];
  readPolicyFile?: (path: string) => unknown;
}): ReturnType<typeof parseConductorPolicy> {
  if (typeof input.policyFlag === "string" && input.policyFlag.trim() !== "") {
    return parseConductorPolicy((input.readPolicyFile ?? readPolicy)(input.policyFlag));
  }
  const metaPolicy = input.resume ? replayConductorJournal(input.journalLines).meta?.policy : undefined;
  return parseConductorPolicy(metaPolicy ?? {});
}

function parseArgsJson(argsJson: string | undefined): unknown {
  if (argsJson === undefined) return undefined;
  try {
    return JSON.parse(argsJson) as unknown;
  } catch (error) {
    throw new Error(`fleet program args JSON is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function handleConductorDaemonCommand(input: ConductorDaemonCommandInput): Promise<unknown> {
  if (!input.flags.manifest) throw new Error("fleet conductor-daemon requires --manifest.");
  const manifestPath = String(input.flags.manifest);
  const paths = conductorPathsForManifest(manifestPath);
  const manifest = readFleetManifest(manifestPath);
  const resume = input.flags.resume === true;
  const journalLines = resume ? readConductorJournalLines(paths.journalPath) : [];
  const policy = resolveConductorDaemonPolicy({
    policyFlag: input.flags.policy,
    resume,
    journalLines,
    readPolicyFile: readPolicy
  });
  const replay = resume ? replayConductorJournal(journalLines, policy) : undefined;
  const programFlag = input.flags.program;
  const programMode =
    programFlag === true ||
    (typeof programFlag === "string" && programFlag.trim() !== "") ||
    replay?.state?.mode === "program";
  const programRun = programMode ? readConductorProgramRun(paths.programRunPath) : undefined;
  if (programMode && !programRun) {
    throw new Error(`fleet conductor-daemon --program requires ${paths.programRunPath}.`);
  }
  return await runFleetConductor({
    manifestPath,
    policy,
    resume,
    store: input.runtimeStore,
    refreshForPoll: (scope) => input.refreshRuntimeStoreForPoll({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      ...(scope?.runId ? { runId: scope.runId } : {}),
      ...(scope?.sinceSequence !== undefined ? { sinceSequence: scope.sinceSequence } : {})
    }),
    ...(programRun
      ? {
          program: {
            run: programRun,
            args: parseArgsJson(programRun.argsJson),
            budget: {
              recommendedMaxConcurrent: manifest.resourceBudget.recommendedMaxConcurrent,
              profile: manifest.resourceBudget.profile
            }
          }
        }
      : {})
  });
}
