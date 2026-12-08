import {
  checkRecommendationRevision,
  type AgentSurface,
  type EmbeddingProvider,
  type HubDataset,
  type HubStore,
  type ImportSurface,
  type PreparedSkillForgeEmbeddings,
  type SkillCandidate,
  type SkillListSummary,
  type SkillForgeEvaluation,
  type SkillReadRecord,
  type UUID
} from "@serai/core";
import type { runSyncSkillsCommand } from "../../sync-skills.js";
import { locateVerbTokens } from "../../dispatch/verb-argv.js";

/**
 * The per-call context every skills verb runs against, and the pieces of a skills invocation more
 * than one concern module reads: the argv grammar (SKR-34 / A14), the store read seams, the forge
 * dedup scope, the hook-ledger session lookup, and the recommendation revision gate.
 *
 * Leaf module of `handlers/skills/`: it imports no sibling and never the dispatcher, so the concern
 * modules can share it without an import cycle.
 */

export interface SkillsCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  argv: readonly string[];
  requireActorForCommand: (actorId: string, command: string) => string;
  assertImportSurface: (value: string) => ImportSurface;
  persistSkillForgeEvaluation: (result: SkillForgeEvaluation) => SkillForgeEvaluation;
  flushRuntimeStore: () => Promise<void>;
  /**
   * Optional embedding provider override for skill-embed-backfill. Defaults to the env-selected
   * provider (`createSkillForgeEmbeddingProvider(process.env)`). Tests inject a
   * `RemoteEmbeddingProvider` with a fake `fetch` here so the remote retry/skip path is exercised
   * against the real HTTP boundary without touching global fetch.
   */
  embeddingProvider?: EmbeddingProvider;
  /** Test/host seam for exercising transient sync failures without mutating module globals. */
  syncSkillsRunner?: typeof runSyncSkillsCommand;
}

/**
 * What a skills verb receives. Built ONCE per call by `handleSkillsCommand` (`../skills.ts`) from the
 * caller's {@link SkillsCommandInput}; a verb destructures only the fields it reads.
 */
export interface SkillsCommandContext extends SkillsCommandInput {
  /**
   * The verb that runs. An A14 delegate label (`skill:get`, ...) is already re-spelled to the dashed
   * verb it stands for, so the delegate's own handler runs unmodified and its JSON is identical.
   */
  command: string;
  /** The argv re-spelled for {@link SkillsCommandContext.command}, so the delegate's argv scanners see their own verb. */
  argv: readonly string[];
  /** The caller's input exactly as received — what a verb that re-enters the dispatcher spreads. */
  input: SkillsCommandInput;
  /** Persist freshly prepared Skill Forge embeddings back onto the candidates they were computed for. */
  cachePreparedSkillEmbeddings: (skills: SkillCandidate[], prepared: PreparedSkillForgeEmbeddings) => void;
  /**
   * Re-enter the skills dispatcher (`hub skill` routes to `skill-use` / `skill-get` / `skill-find`).
   * Injected — it is `handleSkillsCommand` — so no concern module imports the dispatcher back.
   */
  dispatch: (input: SkillsCommandInput) => Promise<unknown>;
}

/** One skills verb: the former `handleSkillsCommand` case body for that verb. */
export type SkillsVerbHandler = (ctx: SkillsCommandContext) => Promise<unknown>;

export interface HydrationDegradeReadableStore {
  lastHydrationDegrade?: {
    facets?: readonly string[];
    reason?: string;
  };
}

export interface TargetedSkillReadStore {
  listSkillSummariesTargeted?: (input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    scope?: "global" | "project";
    query?: string;
    limit?: number;
  }) => Promise<SkillListSummary[]>;
  listSkillBodiesTargeted?: (input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    scope?: "global" | "project";
    query?: string;
    limit?: number;
  }) => Promise<{ candidates: SkillCandidate[]; skills: SkillReadRecord[] }>;
  getSkillTargeted?: (input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    requested: string;
  }) => Promise<{ candidate?: SkillCandidate; skill?: SkillReadRecord; summaries: SkillListSummary[] }>;
  refresh?: (
    input?: { workspaceId?: string; projectId?: string },
    options?: {
      sections?: string[];
      degradeOnError?: boolean;
      requiredSections?: string[];
    }
  ) => Promise<unknown>;
}

/**
 * Value-bearing flags the LEGACY scanner skips so `hub skill-get --name x deploy-check` still finds
 * its positional. Hand-maintained and therefore unsound as a general rule: every global flag the
 * CLI grows has to be remembered here, and `--runId` was not — `hub skill rate <slug> misled
 * --runId run_123` read `run_123` as the third positional and persisted it as the outcome note.
 *
 * The A14 verbs do NOT rely on this set (see {@link skillPositionals}); it stays only for the two
 * pre-existing verbs whose published form allows a flag before the positional.
 */
const SKILL_VALUE_FLAGS = new Set([
  "--workspace", "-w", "--project", "-p", "--surface", "--actor", "--homeDir",
  "--session", "--limit", "--query", "--name", "--skillId"
]);

/** The verbs whose grammar is `<verb> [<sub>] <positional...> [flags]` — positionals come FIRST. */
const SKILL_LEADING_POSITIONAL_COMMANDS = new Set(["skill", "skill:save", "skill:rate"]);

/**
 * Flag tokens that carry NO value, so a bare token right after one of them is a stray positional
 * rather than that flag's argument.
 *
 * Deliberately small and deliberately advisory. A name MISSING from here degrades to exactly
 * today's behaviour — the bare token is charged to the flag and dropped — while a name wrongly
 * listed here would refuse a LEGAL invocation. Silence is the safe failure mode for this set, so
 * it stays conservative and never becomes a general flag registry (see {@link SKILL_VALUE_FLAGS}
 * for why a hand-maintained registry cannot be load-bearing here).
 */
const SKILL_VALUELESS_FLAGS = new Set([
  "--json", "--quiet", "--verbose", "--debug", "--force", "--yes", "-y",
  "--projectTree", "--project-tree", "--dryRun", "--dry-run", "--apply", "--stdin", "--help", "-h"
]);

/**
 * A token that is actually spelled like a FLAG: `-x`, `--name`, `--name=value`.
 *
 * `startsWith("-")` is not good enough for the stray-positional scan, and the difference is not
 * academic: an authored SKILL.md body opens with the frontmatter fence `---`, so a bare
 * `startsWith("-")` reads the body itself as a flag, lets it "consume" the slug behind it, and the
 * stray token disappears again. `-` (the stdin spelling of `--contentFile`) is the same trap.
 */
const SKILL_FLAG_TOKEN_RE = /^--?[A-Za-z][\w.-]*(?:=|$)/;

/**
 * Index of the first argument token of a skills verb: past the verb head and, for the A14 parent
 * form (`hub skill save …`), past the sub-verb too. Shared by every argv scanner below so they can
 * never disagree about where the verb ends and its arguments begin.
 */
function skillArgvStart(argv: readonly string[], command: string): number {
  // The shared locator handles every spelling (`skill:save`, `skill save`, `skill-get`); the
  // head-only fallback keeps the old answer for an argv that does not spell the verb at all.
  const located = locateVerbTokens(argv, command);
  if (located) return located.end;
  const colon = command.indexOf(":");
  const headIndex = argv.indexOf(colon > 0 ? command.slice(0, colon) : command);
  return headIndex >= 0 ? headIndex + 1 : 0;
}

/**
 * SKR-34: the first bare token in FLAG LAND that no flag can account for, or `undefined`.
 *
 * {@link skillPositionals} stops the positional scan at the first flag so an unlisted value flag
 * can never leak its value into a durable field. That plugged the leak but opened a quieter hole:
 * everything after the first flag was simply DISCARDED, so `hub skill save --content "# X" my-slug`
 * dropped `my-slug`, fell through to the frontmatter/`--name` fallback, and saved a body under a
 * slug the caller never typed. A silently wrong durable write is worse than a refusal.
 *
 * The scan is structural, not a registry lookup: a value-bearing flag eats exactly ONE following
 * bare token, so the SECOND consecutive bare token in flag land cannot be any flag's argument and
 * is reported. {@link SKILL_VALUELESS_FLAGS} additionally catches the `--json my-slug` shape.
 * Under-detection leaves today's behaviour; it never manufactures a refusal for a legal call.
 */
export function strayPositionalAfterFlag(argv: readonly string[], command: string): string | undefined {
  if (!SKILL_LEADING_POSITIONAL_COMMANDS.has(command)) return undefined;
  let sawFlag = false;
  for (let index = skillArgvStart(argv, command); index < argv.length; index += 1) {
    const token = argv[index]!;
    if (SKILL_FLAG_TOKEN_RE.test(token)) {
      sawFlag = true;
      // `--flag=value` carries its own argument; a valueless flag has none to carry.
      if (token.includes("=") || SKILL_VALUELESS_FLAGS.has(token)) continue;
      const next = argv[index + 1];
      if (next !== undefined && !SKILL_FLAG_TOKEN_RE.test(next)) index += 1;
      continue;
    }
    if (sawFlag && token.trim()) return token;
  }
  return undefined;
}

/** The refusal {@link strayPositionalAfterFlag} earns: total, named, and before any read or write. */
export function positionalAfterFlagRefusal(verb: "skill" | "skill save" | "skill rate", token: string, grammar: string) {
  return {
    error: {
      code: "positional_after_flag",
      token,
      message: `${verb} refuses "${token}": a positional argument after a flag is ambiguous, so it is never guessed and never silently dropped. Positionals come first.`,
      hint: `Retype it as: ${grammar}`
    }
  };
}

/**
 * Positional arguments of a skills verb, in order.
 *
 * Handles BOTH spellings: the dashed verb (`hub skill-get <slug>`, argv[0] = `skill-get`) and the
 * A14 parent form (`hub skill get <slug>`, argv[0] = `skill`, argv[1] = `get`, so the first real
 * positional is argv[2]). Without the sub-verb skip, `hub skill get deploy-check` resolved the
 * slug `skill` — the parent verb's own name.
 *
 * For the A14 verbs the scan STOPS at the first `-` token instead of consulting a hand-maintained
 * skip-set. Their published grammar puts positionals first, and stopping there means no flag value
 * can EVER be read as a positional — an unlisted value flag would otherwise leak its value into a
 * durable field (`--runId run_123` became an outcome note). The legacy verbs keep the old scan so
 * an invocation that already worked keeps working.
 */
export function skillPositionals(argv: readonly string[], command: string): string[] {
  let index = skillArgvStart(argv, command);
  const stopAtFirstFlag = SKILL_LEADING_POSITIONAL_COMMANDS.has(command);
  const values: string[] = [];
  for (; index < argv.length; index += 1) {
    const value = argv[index]!;
    if (value.startsWith("-")) {
      if (stopAtFirstFlag) break;
      if (SKILL_VALUE_FLAGS.has(value)) index += 1;
      continue;
    }
    const trimmed = value.trim();
    if (trimmed) values.push(trimmed);
  }
  return values;
}

export function positionalSkillValue(argv: readonly string[], command: string): string | undefined {
  return skillPositionals(argv, command)[0];
}

/**
 * The flag tokens of a skills invocation, with every positional dropped. A delegated call rebuilds
 * its own argv as `[<verb>, <positional>, ...skillFlagArgv(...)]` so the delegate's own argv-shaped
 * checks (`flagProvided("limit")`, its positional scan) see what the caller typed while the
 * positional is re-spelled for it.
 *
 * Values are carried for {@link SKILL_VALUE_FLAGS} only, which is sufficient here: the delegate
 * reads every flag VALUE from `flags` (passed through untouched), and the synthetic argv always
 * places the positional first, so a flag left without its value can never shift one.
 */
export function skillFlagArgv(argv: readonly string[], command: string): string[] {
  let index = skillArgvStart(argv, command);
  const tokens: string[] = [];
  for (; index < argv.length; index += 1) {
    const value = argv[index]!;
    if (!value.startsWith("-")) continue;
    tokens.push(value);
    if (SKILL_VALUE_FLAGS.has(value) && index + 1 < argv.length) {
      tokens.push(argv[index + 1]!);
      index += 1;
    }
  }
  return tokens;
}

/**
 * The session the harness last recorded for this actor (and surface, when known), with the SCOPE the
 * ledger recorded it under — the surface and the projectId of that winning event.
 *
 * Nothing on this machine persists a "current session" file — the CLI reads the id out of each hook
 * payload (`harness-hook.ts` `session_id ?? sessionId`) and never writes it anywhere local. The
 * durable trace of it is the hook-event ledger, so resolve from there instead of minting a new
 * local state file: newest matching event wins. `projectId` is deliberately NOT matched — the same
 * session legitimately spans a global and a project-scoped call — which is exactly why the winning
 * event's own `projectId` is REPORTED: a caller that has to join on scope (the read-time closeout)
 * must join on the scope the load was recorded under, not on the project the CLI happens to be
 * bound to. Matching on it would lose the session; guessing it loses the loads.
 */
export function lastHarnessSession(
  snapshot: Pick<HubDataset, "hookEvents">,
  scope: { workspaceId: string; actorId: string; surface?: string; sessionId?: string }
): { sessionId: string; surface: AgentSurface; projectId?: string; createdAt: string } | undefined {
  let best: { sessionId: string; surface: AgentSurface; projectId?: string; createdAt: string } | undefined;
  for (const event of snapshot.hookEvents) {
    if (event.workspaceId !== scope.workspaceId) continue;
    if (event.actorId !== scope.actorId) continue;
    if (scope.surface && event.surface !== scope.surface) continue;
    if (!event.sessionId) continue;
    // Only set when the caller already KNOWS the session (`--session`) and is asking this ledger
    // scan for the scope that session ran under — the read-time closeout join matches on both.
    if (scope.sessionId && event.sessionId !== scope.sessionId) continue;
    if (!best || event.createdAt > best.createdAt) {
      best = {
        sessionId: event.sessionId,
        surface: event.surface,
        ...(event.projectId ? { projectId: event.projectId } : {}),
        createdAt: event.createdAt
      };
    }
  }
  return best;
}

export type HarnessSession = NonNullable<ReturnType<typeof lastHarnessSession>>;

/**
 * The DEFAULT session of a project-bound `skill doctor` (SKR-42-FU1) and `skill rate` (SKR-42-FU3).
 *
 * `lastHarnessSession` takes the actor's newest hook event wherever it was recorded, so a doctor
 * run in repo A resolved the session the same actor had just used in repo B and then answered
 * "none loaded in this session" about a session that is not this project's (or, when that session
 * also had global rows, reported them as if they were). A session is a candidate here only when it
 * is this project's or nobody's:
 *  - it has at least one event recorded under the bound project, or
 *  - it has no project-scoped event at all (a global-only session).
 * A session whose only project rows belong to ANOTHER project is never a candidate, global half
 * included. Among candidates the newest event that is global or in the bound project wins, and
 * that event supplies the surface the join is asked about.
 */
export function lastHarnessSessionForProject(
  snapshot: Pick<HubDataset, "hookEvents">,
  scope: { workspaceId: string; actorId: string; surface?: string; projectId: string }
): HarnessSession | undefined {
  const sessions = new Map<string, { newestVisible?: HarnessSession; inProject: boolean; inOtherProject: boolean }>();
  for (const event of snapshot.hookEvents) {
    if (event.workspaceId !== scope.workspaceId) continue;
    if (event.actorId !== scope.actorId) continue;
    if (scope.surface && event.surface !== scope.surface) continue;
    if (!event.sessionId) continue;
    const session = sessions.get(event.sessionId) ?? { inProject: false, inOtherProject: false };
    sessions.set(event.sessionId, session);
    if (event.projectId && event.projectId !== scope.projectId) {
      session.inOtherProject = true;
      continue;
    }
    if (event.projectId) session.inProject = true;
    if (!session.newestVisible || event.createdAt > session.newestVisible.createdAt) {
      session.newestVisible = {
        sessionId: event.sessionId,
        surface: event.surface,
        ...(event.projectId ? { projectId: event.projectId } : {}),
        createdAt: event.createdAt
      };
    }
  }
  let best: HarnessSession | undefined;
  for (const session of sessions.values()) {
    if (!session.newestVisible) continue;
    if (!session.inProject && session.inOtherProject) continue;
    if (!best || session.newestVisible.createdAt > best.createdAt) best = session.newestVisible;
  }
  return best;
}

export function skillsForForgeDedup(snapshot: HubDataset, workspaceId: string, projectId?: string, includeArchived = true): SkillCandidate[] {
  return snapshot.skills.filter((skill) =>
    skill.workspaceId === workspaceId &&
    (skill.scope === "global" || skill.projectId === projectId) &&
    (includeArchived || skill.status !== "archived")
  );
}

export function expectedRevisionFlag(value: unknown): number | undefined {
  return value === undefined || value === null ? undefined : Number(value);
}

export function revisionGate(snapshot: HubDataset, input: { workspaceId: string; projectId?: string; recommendationId?: string; expectedRevision?: number }) {
  return checkRecommendationRevision(snapshot, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    recommendationId: input.recommendationId,
    expectedRevision: input.expectedRevision
  });
}
