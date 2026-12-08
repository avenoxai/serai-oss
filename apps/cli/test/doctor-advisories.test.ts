import { createDemoDataset, createResourceMarking, type SkillCandidate } from "@serai/core";
import { composeDoctorOperationalReport, type DoctorProcessCensus } from "../src/doctor-census.js";
import { describe, expect, it } from "vitest";

import {
  hostCommandConfigDirectoryFindings,
  reservedSkillSlugFindings as findingsForDataset,
  withDoctorAdvisories,
  type HostCommandParentEntry
} from "../src/doctor-advisories.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

const emptyCensus: DoctorProcessCensus = {
  bounded: { maxTempHomes: 128, maxProcessRows: 2048, maxFleetManifests: 64, maxArtifactErrors: 64, staleCodexThresholdMs: 21600000 },
  scanned: { tempHomes: 0, processRows: 0, ownedFleetProcessGroups: 0 },
  orphanBenchHomes: [], unownedDetachedSyncDaemons: [], staleCodexExecGroups: [],
  artifactErrors: [], artifactErrorsTruncated: false
};

function skill(id: string, name: string, extra: { workspaceId?: string; projectId?: string; scope?: "global" | "project" } = {}) {
  return { ...createDemoDataset().skills[0]!, id, name, workspaceId: extra.workspaceId ?? "ws_demo", projectId: extra.projectId, scope: extra.scope ?? "global", status: "active" } as SkillCandidate;
}

function reservedSkillSlugFindings(skills: SkillCandidate[], scope: { workspaceId: string; projectId?: string; actorId?: string }) {
  const dataset = createDemoDataset();
  dataset.skills = skills;
  return findingsForDataset(dataset, { actorId: "agent_codex", ...scope });
}

function dir(mode: number): HostCommandParentEntry {
  return { mode: 0o40000 | mode, directory: true, symbolicLink: false };
}

describe("reservedSkillSlugFindings", () => {
  it("reports a reserved legacy row with the shared normalized slug", () => {
    const findings = reservedSkillSlugFindings([skill("skill_reserved", " Doctor "), skill("skill_safe", "incident response")], SCOPE);
    expect(findings).toEqual([expect.objectContaining({
      level: "advisory",
      code: "reserved-skill-slug",
      skillId: "skill_reserved",
      slug: "doctor"
    })]);
    expect(findings[0]?.detail).toMatch(/^Existing skill skill_reserved uses the reserved slug "doctor"/);
  });

  it("names only rows in the doctor's workspace and project scope", () => {
    const findings = reservedSkillSlugFindings([
      skill("other_workspace", "doctor", { workspaceId: "ws_b" }),
      skill("other_project", "doctor", { scope: "project", projectId: "proj_b" }),
      skill("this_project", "doctor", { scope: "project", projectId: "proj_serai" }),
      skill("workspace_global", "doctor")
    ], SCOPE);
    expect(findings.map((finding) => finding.skillId)).toEqual(["this_project", "workspace_global"]);
    expect(reservedSkillSlugFindings([skill("this_project", "doctor", { scope: "project", projectId: "proj_serai" })], { workspaceId: "ws_demo" }))
      .toEqual([]);
  });

  it.each([
    ["empty", ""],
    ["whitespace", "   "],
    ["punctuation only", "---"],
    ["non-string", 42 as unknown as string]
  ])("ignores a %s name", (_label, name) => {
    expect(reservedSkillSlugFindings([skill("odd", name)], SCOPE)).toEqual([]);
  });

  it.each([true, false])("suppresses private and unpublished skill identifiers in compact=%s reports", (compact) => {
    const dataset = createDemoDataset();
    const privateSkill = skill("private_reserved", "doctor");
    const readable = skill("readable_reserved", "doctor");
    const unpublished = { ...skill("unpublished_reserved", "doctor"), status: "draft" as const };
    dataset.skills = [privateSkill, readable, unpublished];
    dataset.resourceMarkings.push(createResourceMarking({
      workspaceId: SCOPE.workspaceId, resourceKind: "skill", resourceId: privateSkill.id,
      audience: "seat-private", seatOwnerId: "user_avenox", createdBy: "agent_codex"
    }));
    const findings = findingsForDataset(dataset, { ...SCOPE, actorId: "agent_readonly" });
    expect(findings.map(finding => finding.skillId)).toEqual([readable.id]);
    const base = withDoctorAdvisories({ verdict: "proceed" as const }, findings);
    const diagnostics = { syncHealth: { health: { verdict: "ok" as const } }, processCensus: emptyCensus };
    const report = compact
      ? composeDoctorOperationalReport(base, diagnostics, { compact: true })
      : composeDoctorOperationalReport(base, diagnostics);
    expect(JSON.stringify(report)).not.toContain(privateSkill.id);
    expect(JSON.stringify(report)).not.toContain(unpublished.id);
    expect(JSON.stringify(report)).toContain(readable.id);
    expect(findingsForDataset(dataset, { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId })).toEqual([]);
    expect(findingsForDataset(dataset, { ...SCOPE, actorId: "unknown_actor" })).toEqual([]);
  });

  it("returns nothing for an empty skill list", () => {
    expect(reservedSkillSlugFindings([], SCOPE)).toEqual([]);
  });
});

describe("hostCommandConfigDirectoryFindings", () => {
  it("names every group- or other-writable parent with its exact mode", () => {
    const entries = new Map([["/secure/config", dir(0o770)], ["/secure", dir(0o755)], ["/", dir(0o777)]]);
    expect(hostCommandConfigDirectoryFindings("/secure/config/host.json", {
      platform: "linux",
      entry: (path) => entries.get(path)
    })).toEqual([
      expect.objectContaining({ code: "host-command-config-directory-permissions", path: "/secure/config", mode: "0770" }),
      expect.objectContaining({ path: "/", mode: "0777" })
    ]);
  });

  it("treats 0755 and 0700 as acceptable, and 0775 / 0757 as refused, matching the loader's 0o022 mask", () => {
    const run = (mode: number) => hostCommandConfigDirectoryFindings("/d/host.json", {
      platform: "darwin",
      entry: (path) => (path === "/d" ? dir(mode) : dir(0o755))
    });
    expect(run(0o755)).toEqual([]);
    expect(run(0o700)).toEqual([]);
    expect(run(0o775).map((finding) => finding.mode)).toEqual(["0775"]);
    expect(run(0o757).map((finding) => finding.mode)).toEqual(["0757"]);
  });

  it("names a symbolic-link or non-directory parent, which the loader also refuses", () => {
    const entries = new Map<string, HostCommandParentEntry>([
      ["/a/b", { mode: 0o120755, directory: false, symbolicLink: true }],
      ["/a", { mode: 0o100644, directory: false, symbolicLink: false }],
      ["/", dir(0o755)]
    ]);
    const findings = hostCommandConfigDirectoryFindings("/a/b/host.json", { platform: "linux", entry: (path) => entries.get(path) });
    expect(findings.map((finding) => finding.path)).toEqual(["/a/b", "/a"]);
    expect(findings[0]?.detail).toMatch(/is a symbolic link;/);
    expect(findings[1]?.detail).toMatch(/is not a directory;/);
  });

  it("skips a parent it cannot read rather than guessing", () => {
    expect(hostCommandConfigDirectoryFindings("/x/y/host.json", { platform: "linux", entry: () => undefined })).toEqual([]);
  });

  it.each([undefined, "", "relative/config.json", "/secure/../secure/host.json", "/secure//host.json"])(
    "reads nothing for an unset, relative or non-canonical path %j",
    (path) => {
      expect(hostCommandConfigDirectoryFindings(path, { platform: "linux", entry: () => { throw new Error("must not read"); } })).toEqual([]);
    }
  );

  it("does not interpret POSIX modes on Windows", () => {
    expect(hostCommandConfigDirectoryFindings("C:/host.json", { platform: "win32", entry: () => dir(0o777) })).toEqual([]);
  });
});

describe("withDoctorAdvisories", () => {
  const finding = reservedSkillSlugFindings([skill("s", "doctor")], SCOPE);

  it("promotes proceed to proceed-with-info and never touches stop", () => {
    expect(withDoctorAdvisories({ verdict: "proceed" as const }, finding).verdict).toBe("proceed-with-info");
    expect(withDoctorAdvisories({ verdict: "proceed-with-info" as const }, finding).verdict).toBe("proceed-with-info");
    expect(withDoctorAdvisories({ verdict: "stop" as const }, finding).verdict).toBe("stop");
  });

  it("leaves the report untouched when there is nothing to say", () => {
    const report = { verdict: "proceed" as const, allWired: true };
    expect(withDoctorAdvisories(report, [])).toBe(report);
  });

  it("never changes wiring health fields", () => {
    const out = withDoctorAdvisories({ verdict: "proceed" as const, allWired: true }, finding);
    expect(out.allWired).toBe(true);
    expect(out.advisories).toHaveLength(1);
  });
});
