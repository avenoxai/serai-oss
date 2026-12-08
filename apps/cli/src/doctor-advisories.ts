import { lstatSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

import { isSkillLoadableByActor, reservedSkillSlugRefusal, resolveActorAccess, type HubDataset } from "@serai/core";

export interface DoctorAdvisoryFinding {
  level: "advisory";
  code: "reserved-skill-slug" | "host-command-config-directory-permissions";
  detail: string;
  skillId?: string;
  slug?: string;
  path?: string;
  mode?: string;
}

function octal(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, "0");
}

/**
 * Read-only diagnostics for legacy skill rows that a current `hub skill` sub-verb shadows. Only rows
 * readable by the resolved actor in the doctor's own scope are named: the workspace's global rows plus the bound project's rows.
 */
export function reservedSkillSlugFindings(
  dataset: HubDataset,
  scope: { workspaceId: string; projectId?: string; actorId?: string }
): DoctorAdvisoryFinding[] {
  const actorId = scope.actorId;
  if (!actorId || !resolveActorAccess(dataset, scope.workspaceId, actorId).role) return [];
  const inScope = dataset.skills.filter((skill) =>
    skill.workspaceId === scope.workspaceId &&
    (skill.scope === "global" || (scope.projectId !== undefined && skill.projectId === scope.projectId)));
  return inScope.flatMap((skill) => {
    if (!isSkillLoadableByActor({ dataset, ...scope, actorId, skill })) return [];
    if (typeof skill.name !== "string" || !skill.name.trim()) return [];
    const refusal = reservedSkillSlugRefusal(skill.name);
    return refusal
      ? [{
          level: "advisory" as const,
          code: "reserved-skill-slug" as const,
          skillId: skill.id,
          slug: refusal.slug,
          detail: `Existing skill ${skill.id} uses the reserved slug "${refusal.slug}" and is shadowed by the matching hub skill sub-verb. Rename the skill to make it loadable.`
        }]
      : [];
  });
}

/** What doctor needs to know about one parent directory; `undefined` when it cannot be read. */
export interface HostCommandParentEntry {
  mode: number;
  directory: boolean;
  symbolicLink: boolean;
}

function lstatParentEntry(path: string): HostCommandParentEntry | undefined {
  try {
    const stat = lstatSync(path);
    return { mode: stat.mode, directory: stat.isDirectory(), symbolicLink: stat.isSymbolicLink() };
  } catch {
    return undefined;
  }
}

/**
 * Name every parent directory of the configured host-command file that the secure loader refuses
 * (`assertSecureParentChain` in core host-command-runtime.ts: a symbolic link, a non-directory, or
 * a group- or other-writable mode). The loader's own refusal stays static; this is the local,
 * operator-invoked explanation. A path the loader rejects before the walk (unset, relative or not
 * canonical) and Windows report nothing here.
 */
export function hostCommandConfigDirectoryFindings(
  configuredPath: string | undefined,
  host: { platform: NodeJS.Platform; entry(path: string): HostCommandParentEntry | undefined } = {
    platform: process.platform,
    entry: lstatParentEntry
  }
): DoctorAdvisoryFinding[] {
  if (host.platform === "win32" || !configuredPath || !isAbsolute(configuredPath) || resolve(configuredPath) !== configuredPath) return [];
  const findings: DoctorAdvisoryFinding[] = [];
  let current = dirname(configuredPath);
  for (;;) {
    const entry = host.entry(current);
    if (entry && (entry.symbolicLink || !entry.directory)) {
      findings.push({
        level: "advisory",
        code: "host-command-config-directory-permissions",
        path: current,
        mode: octal(entry.mode),
        detail: `Host-command config parent ${current} is ${entry.symbolicLink ? "a symbolic link" : "not a directory"}; the secure loader requires real directories on the whole parent chain.`
      });
    } else if (entry && (entry.mode & 0o022) !== 0) {
      findings.push({
        level: "advisory",
        code: "host-command-config-directory-permissions",
        path: current,
        mode: octal(entry.mode),
        detail: `Host-command config directory ${current} has mode ${octal(entry.mode)}; the secure loader refuses group- or other-writable directories.`
      });
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return findings;
}

export function withDoctorAdvisories<Report extends { verdict?: "proceed" | "proceed-with-info" | "stop" }>(
  report: Report,
  findings: readonly DoctorAdvisoryFinding[]
): Report & { advisories?: readonly DoctorAdvisoryFinding[] } {
  if (findings.length === 0) return report;
  return {
    ...report,
    ...(report.verdict === "proceed" ? { verdict: "proceed-with-info" as const } : {}),
    advisories: findings
  };
}
