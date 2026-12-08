import { HUB_MCP_TOOL_NAMES } from "./registry/control-verbs.js";
import { SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS, skillDescriptionCharacterCount } from "./skill-forge/validation.js";
import type { SkillCandidate, UUID } from "./types.js";

export type SkillStalenessFindingKind = "missing-path" | "missing-tool" | "dead-command";

export interface SkillStalenessFinding {
  skillId: UUID;
  kind: SkillStalenessFindingKind;
  detail: string;
  evidence: string;
}

export interface SkillDescriptionBudgetOffender {
  skillId: UUID;
  skillName: string;
  descriptionCharacters: number;
}

export interface SkillDescriptionBudgetAdvisory {
  kind: "description-budget";
  severity: "advisory";
  budgetCharacters: number;
  overBudgetCount: number;
  worstOffenders: SkillDescriptionBudgetOffender[];
  detail: string;
}

export const SKILL_DESCRIPTION_ADVISORY_OFFENDER_LIMIT = 5;

export interface AnalyzeSkillStalenessInput {
  skill: Pick<SkillCandidate, "id" | "draftContent" | "description" | "triggerReason" | "evidence">;
  fsProbe?: (path: string) => boolean;
  cliVerbs?: Iterable<string>;
  /**
   * Adds the names this surface can call beyond the hub's
   * own MCP contract (the governed catalog's names and provider slugs). The contract
   * (`HUB_MCP_TOOL_NAMES`) is always known, so no caller can drop it (DEC0924-C-NEW-1).
   */
  toolNames?: Iterable<string>;
  /** False only when catalog hydration was absent/degraded; absence is not an empty catalog. */
  missingToolProbeAvailable?: boolean;
}

const knownRepoTopDirs = ["packages/", "apps/", "docs/", "scripts/", "supabase/", ".agents/"];

/** The hub's own MCP contract, always live for the `missing-tool` check (DEC0924-C-NEW-1). */
const hubMcpToolNames: ReadonlySet<string> = new Set(HUB_MCP_TOOL_NAMES);

// This intentionally returns a catalog-level advisory rather than a SkillStalenessFinding.
// The gardener persists every staleness finding as a repair source, so keeping the shapes
// separate grandfathers existing rows and prevents one improvement item per legacy skill.
export function analyzeSkillDescriptionBudget(
  skills: Iterable<Pick<SkillCandidate, "id" | "name" | "description">>
): SkillDescriptionBudgetAdvisory[] {
  const offenders = [...skills]
    .map((skill) => ({
      skillId: skill.id,
      skillName: skill.name,
      descriptionCharacters: skillDescriptionCharacterCount(skill.description)
    }))
    .filter((skill) => skill.descriptionCharacters > SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS)
    .sort((left, right) =>
      right.descriptionCharacters - left.descriptionCharacters ||
      left.skillName.localeCompare(right.skillName) ||
      left.skillId.localeCompare(right.skillId)
    );
  if (!offenders.length) return [];
  const worstOffenders = offenders.slice(0, SKILL_DESCRIPTION_ADVISORY_OFFENDER_LIMIT);
  return [{
    kind: "description-budget",
    severity: "advisory",
    budgetCharacters: SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS,
    overBudgetCount: offenders.length,
    worstOffenders,
    detail: `${offenders.length} skill descriptions exceed the ${SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS}-character authoring budget; worst offenders: ${worstOffenders
      .map((offender) => `${offender.skillName} (${offender.descriptionCharacters})`)
      .join(", ")}.`
  }];
}

function bodyForSkill(skill: AnalyzeSkillStalenessInput["skill"]): string {
  const evidence = skill.evidence ?? {};
  return [
    skill.draftContent,
    typeof evidence.body === "string" ? evidence.body : undefined,
    typeof evidence.markdown === "string" ? evidence.markdown : undefined,
    typeof evidence.content === "string" ? evidence.content : undefined,
    skill.description,
    skill.triggerReason
  ].filter((value): value is string => Boolean(value)).join("\n");
}

function uniq(values: Iterable<string>): string[] {
  return [...new Set([...values].filter(Boolean))].sort();
}

function extractInlineCode(body: string): string[] {
  const matches: string[] = [];
  const withoutFences = body.replace(/```[\s\S]*?```/g, "");
  for (const match of withoutFences.matchAll(/`([^`\n]+)`/g)) matches.push(match[1]!.trim());
  return matches;
}

function extractMarkdownLinks(body: string): string[] {
  const matches: string[] = [];
  for (const match of body.matchAll(/\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    matches.push(match[1]!.trim());
  }
  return matches;
}

function isRepoRelativePath(value: string): boolean {
  return value.startsWith("./") || knownRepoTopDirs.some((prefix) => value.startsWith(prefix));
}

function normalizeRepoPath(value: string): string {
  const cleaned = value.replace(/^<|>$/g, "").split("#")[0]!.split("?")[0]!;
  return cleaned.startsWith("./") ? cleaned.slice(2) : cleaned;
}

function extractRepoPaths(body: string): string[] {
  const candidates = [...extractInlineCode(body), ...extractMarkdownLinks(body)];
  const paths: string[] = [];
  for (const candidate of candidates) {
    for (const token of candidate.split(/\s+/)) {
      const cleaned = token.replace(/^[("'[\{]+|[)"'\]\},.;:]+$/g, "");
      if (isRepoRelativePath(cleaned)) paths.push(normalizeRepoPath(cleaned));
    }
  }
  return uniq(paths);
}

function extractCliVerbs(body: string): string[] {
  const verbs: string[] = [];
  for (const match of body.matchAll(/\bhub\s+([a-z][a-z0-9:-]*)\b/gi)) verbs.push(match[1]!.toLowerCase());
  return uniq(verbs);
}

function extractHubToolNames(body: string): string[] {
  const names: string[] = [];
  for (const match of body.matchAll(/\bhub_[a-z][a-z0-9_]*\b/g)) names.push(match[0]!);
  return uniq(names);
}

export function analyzeSkillStaleness(input: AnalyzeSkillStalenessInput): SkillStalenessFinding[] {
  const body = bodyForSkill(input.skill);
  const findings: SkillStalenessFinding[] = [];

  if (input.fsProbe) {
    for (const path of extractRepoPaths(body)) {
      if (!input.fsProbe(path)) {
        findings.push({
          skillId: input.skill.id,
          kind: "missing-path",
          detail: path,
          evidence: path
        });
      }
    }
  }

  if (input.cliVerbs) {
    const cliVerbs = new Set([...input.cliVerbs].map((verb) => verb.toLowerCase()));
    for (const verb of extractCliVerbs(body)) {
      if (!cliVerbs.has(verb)) {
        findings.push({
          skillId: input.skill.id,
          kind: "dead-command",
          detail: `hub ${verb}`,
          evidence: `hub ${verb}`
        });
      }
    }
  }

  if (input.missingToolProbeAvailable !== false) {
    const catalogNames = new Set(input.toolNames ?? []);
    for (const name of extractHubToolNames(body)) {
      if (!hubMcpToolNames.has(name) && !catalogNames.has(name)) {
        findings.push({
          skillId: input.skill.id,
          kind: "missing-tool",
          detail: name,
          evidence: name
        });
      }
    }
  }

  return findings;
}
