import { redactSecretsForEmbedding } from "../encryption.js";
import type { UUID } from "../types.js";

export function inScope(resource: { workspaceId: UUID; scope: "global" | "project"; projectId?: UUID }, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

/**
 * Precedence between same-slug skills that are all in scope for one caller; lower wins. A skill
 * bound to the caller's project shadows a workspace-wide namesake, and a row that is neither
 * global nor bound to a project sits between the two. Every slug resolver that has to pick one
 * row (lifecycle reuse, outcome attribution) ranks through this function so they cannot disagree
 * about which skill a slug names. It ranks rows that already passed a scope check: it never
 * admits a row from another workspace or another project by itself.
 */
export function skillScopePrecedence(skill: { scope?: "global" | "project"; projectId?: UUID }, projectId?: UUID): number {
  if (skill.scope === "global") return 2;
  return projectId && skill.projectId === projectId ? 0 : 1;
}

function secretTypes(value: string): string[] {
  return redactSecretsForEmbedding(value).types;
}

export function containsSecret(value: string): boolean {
  return secretTypes(value).length > 0;
}

export function assertNoSkillForgeSecrets(label: string, value: string): void {
  const types = secretTypes(value);
  if (types.length > 0) {
    throw new Error(`Skill Forge ${label} contains secret-looking material (${types.join(", ")}); store a vault reference instead.`);
  }
}

export function unique<T>(items: T[]): T[] {
  return Array.from(new Set(items));
}

export function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}
