import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { hostFlowlyPathOptions } from "../src/skill-roots.js";
import type {
  planConnectSkillMirror as planConnectSkillMirrorType,
  runConnectSkillMirror as runConnectSkillMirrorType,
  SERAI_MIRROR_EXCLUDED_SLUGS as excludedType
} from "../src/sync-skills.js";
import type {
  listInstalledSkillSlugsForSurface as listInstalledType,
  skillScanRootForSurface as skillScanRootType
} from "../src/import-scan.js";
import type { runtimeStore as runtimeStoreType } from "../src/runtime-store.js";

// D6 (skills.continuous-learning.v1) — mirror-on-connect. Reuses the sync-skills push machinery to
// stage the operator's local skills as seat-private hub candidates, excluding Serai's own
// hub-provided skills. Plan-by-default, opt-out, idempotent, seat-private.

process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER = "deterministic";

let planConnectSkillMirror: typeof planConnectSkillMirrorType;
let runConnectSkillMirror: typeof runConnectSkillMirrorType;
let listInstalledSkillSlugsForSurface: typeof listInstalledType;
let skillScanRootForSurface: typeof skillScanRootType;
let SERAI_MIRROR_EXCLUDED_SLUGS: typeof excludedType;
let runtimeStore: typeof runtimeStoreType;

beforeAll(async () => {
  ({ planConnectSkillMirror, runConnectSkillMirror, SERAI_MIRROR_EXCLUDED_SLUGS } = await import("../src/sync-skills.js"));
  ({ listInstalledSkillSlugsForSurface, skillScanRootForSurface } = await import("../src/import-scan.js"));
  ({ runtimeStore } = await import("../src/runtime-store.js"));
});

// CD-12: every mkdtemp fixture this file creates is registered here and removed once the test
// that made it finishes. A full suite run must leave no fixture homes behind — TMPDIR is not
// always a throwaway (2026-08-27: a lane aimed it at the operator's Desktop and 182 stray
// fixture dirs landed there).
const tempDirs: string[] = [];

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "serai-connect-mirror-"));
  tempDirs.push(home);
  return home;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkill(home: string, rel: string, name: string): void {
  const dir = join(home, rel);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    ["---", `name: ${name}`, `description: ${name} local procedure for the mirror test.`, "---", "", `# ${name}`, "", "A durable local procedure."].join("\n"),
    "utf8"
  );
}

describe("planConnectSkillMirror (consent view)", () => {
  it("lists the user's local skills and excludes Serai's own hub-provided skills", () => {
    const home = tempHome();
    writeSkill(home, ".hermes/skills/p6-mirror-alpha", "p6-mirror-alpha");
    writeSkill(home, ".hermes/skills/p6-mirror-beta", "p6-mirror-beta");
    // Serai's own skill installed by connect — must be excluded from the mirror.
    writeSkill(home, ".hermes/skills/serai-agent-bootstrap", "serai-agent-bootstrap");

    const plan = planConnectSkillMirror({ homeDir: home });

    expect(plan.skipped).toBe(false);
    const slugs = plan.skills.map((entry) => entry.slug).sort();
    expect(slugs).toContain("p6-mirror-alpha");
    expect(slugs).toContain("p6-mirror-beta");
    expect(slugs).not.toContain("serai-agent-bootstrap");
    expect(plan.count).toBe(plan.skills.length);
    // Explicit consent line naming what will be mirrored, and the opt-out.
    expect(plan.consent).toContain("seat-private");
    expect(plan.consent).toContain("p6-mirror-alpha");
    expect(plan.consent).toContain("--no-skill-import");
  });

  it("reports skipped with the opt-out reason when disabled", () => {
    const home = tempHome();
    writeSkill(home, ".hermes/skills/p6-mirror-gamma", "p6-mirror-gamma");

    const plan = planConnectSkillMirror({ homeDir: home, disabled: true });
    expect(plan.skipped).toBe(true);
    expect(plan.reason).toBe("--no-skill-import");
    expect(plan.count).toBe(0);
    expect(plan.consent).toContain("--no-skill-import");
  });

  it("excludes every Serai-provided slug by construction", () => {
    expect(SERAI_MIRROR_EXCLUDED_SLUGS).toContain("serai-agent-bootstrap");
    expect(SERAI_MIRROR_EXCLUDED_SLUGS.length).toBeGreaterThan(1);
  });
});

describe("runConnectSkillMirror (apply)", () => {
  it("scans the selected Flowly root while preserving review queues and symlink escape checks", async () => {
    const home = tempHome();
    const selected = tempHome();
    const outside = tempHome();
    vi.stubEnv("FLOWLY_HOME", selected);
    writeSkill(home, ".flowly/skills/flowly-boundary-procedure", "flowly-boundary-procedure");
    writeSkill(selected, "skills/flowly-selected-procedure", "flowly-selected-procedure");
    writeSkill(outside, "escaped", "flowly-selected-escape");
    symlinkSync(join(outside, "escaped"), join(selected, "skills", "flowly-selected-escape"), "dir");
    expect(planConnectSkillMirror({ homeDir: home }).skills.map((skill) => skill.slug)).toEqual(["flowly-boundary-procedure"]);
    const result = await runConnectSkillMirror({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", homeDir: home, apply: true, ...hostFlowlyPathOptions() });
    expect(result.skipped).toBe(false);
    if (result.skipped || result.mode !== "apply" || "direction" in result) throw new Error("expected mirror push apply result");
    const selectedItem = result.plan.items.find((item) => item.slug === "flowly-selected-procedure");
    expect(selectedItem?.sourcePath).toBe(join(selected, "skills", "flowly-selected-procedure", "SKILL.md"));
    expect(selectedItem?.autoApply).toBe(false);
    expect(selectedItem?.findings.some((finding) => finding.kind === "path-escape")).toBe(false);
    expect(result.applied.queued.some((item) => item.slug === "flowly-selected-procedure")).toBe(true);
    const escaped = result.plan.items.find((item) => item.slug === "flowly-selected-escape");
    expect(escaped?.findings.some((finding) => finding.kind === "path-escape" && finding.severity === "block")).toBe(true);
    expect(result.applied.imports).toEqual([]);
    const snapshot = runtimeStore.snapshot();
    expect(snapshot.skills.some((skill) => ["flowly-boundary-procedure", "flowly-selected-procedure", "flowly-selected-escape"].includes(skill.name))).toBe(false);
  });

  it("stages a local skill as a seat-private hub candidate and is idempotent on re-connect", async () => {
    const home = tempHome();
    writeSkill(home, ".hermes/skills/p6-mirror-idem", "p6-mirror-idem");

    const first = await runConnectSkillMirror({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      homeDir: home,
      apply: true
    });
    expect(first.skipped).toBe(false);

    const snapshotOne = runtimeStore.snapshot();
    const mirrored = snapshotOne.skills.find((skill) => skill.name === "p6-mirror-idem");
    expect(mirrored).toBeDefined();
    expect(mirrored?.origin).toBe("imported");

    // Seat-private custody: the mirror is pinned to a seat-private marking owned by the acting seat.
    const marking = snapshotOne.resourceMarkings.find(
      (item) => item.resourceKind === "skill" && item.resourceId === mirrored!.id
    );
    expect(marking?.audience).toBe("seat-private");
    expect(marking?.seatOwnerId).toBe("user_avenox");

    // Re-connect: mirroring the same on-disk skill again must not fork a second skill or a second
    // marking (ledger + dedup + idempotent re-mark).
    await runConnectSkillMirror({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      homeDir: home,
      apply: true
    });
    const snapshotTwo = runtimeStore.snapshot();
    expect(snapshotTwo.skills.filter((skill) => skill.name === "p6-mirror-idem")).toHaveLength(1);
    expect(
      snapshotTwo.resourceMarkings.filter((item) => item.resourceKind === "skill" && item.resourceId === mirrored!.id)
    ).toHaveLength(1);
  });

  it("returns skipped without touching the store when opted out", async () => {
    const home = tempHome();
    writeSkill(home, ".hermes/skills/p6-mirror-optout", "p6-mirror-optout");

    const result = await runConnectSkillMirror({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      homeDir: home,
      apply: true,
      disabled: true
    });
    expect(result.skipped).toBe(true);
    expect(runtimeStore.snapshot().skills.some((skill) => skill.name === "p6-mirror-optout")).toBe(false);
  });
});

describe("listInstalledSkillSlugsForSurface (materialization signal)", () => {
  it("returns slugs for materialized skill dirs and ignores non-skill entries", () => {
    const home = tempHome();
    writeSkill(home, ".hermes/skills/installed-one", "installed-one");
    writeSkill(home, ".hermes/skills/installed-two", "installed-two");
    // A directory without a SKILL.md is not a materialized skill.
    mkdirSync(join(home, ".hermes/skills/not-a-skill"), { recursive: true });

    const slugs = listInstalledSkillSlugsForSurface(home, "hermes");
    expect(slugs.has("installed-one")).toBe(true);
    expect(slugs.has("installed-two")).toBe(true);
    expect(slugs.has("not-a-skill")).toBe(false);
  });

  it("returns an empty set for a home with no skill roots", () => {
    const home = tempHome();
    expect(listInstalledSkillSlugsForSurface(home, "codex").size).toBe(0);
  });

  // G016 (triage-0821): the SessionStart prewarm line labelled every slug in this set as living at
  // the REPO-relative `.agents/skills/<slug>`, but the set is probed against the HOME root below —
  // so a HOME-only skill was advertised at a path that does not exist in a lane worktree. The two
  // must stay the same directory: every reported slug resolves under skillScanRootForSurface.
  it.each(["claude-code", "codex", "hermes", "flowly"] as const)(
    "every %s slug it reports is materialized under skillScanRootForSurface (pointer honesty)",
    (surface) => {
      const home = tempHome();
      const root = skillScanRootForSurface(home, surface);
      expect(root, `${surface} must expose a scan root`).toBeDefined();
      // Containment before the write: every parameterized surface probe must remain under the
      // fixture home. In particular, Flowly resolution must not inherit an ambient profile root.
      expect(root!.startsWith(home), `${surface} scan root must stay inside the fixture home`).toBe(true);
      mkdirSync(join(root!, "pointer-probe"), { recursive: true });
      writeFileSync(
        join(root!, "pointer-probe", "SKILL.md"),
        ["---", "name: pointer-probe", "description: probe.", "---", "", "# pointer-probe"].join("\n"),
        "utf8"
      );

      const slugs = listInstalledSkillSlugsForSurface(home, surface);
      expect(slugs.has("pointer-probe")).toBe(true);
      for (const slug of slugs) {
        expect(existsSync(join(root!, slug, "SKILL.md")), `${slug} must live under ${root}`).toBe(true);
      }
      // The repo-relative path the old prewarm line advertised is NOT where this skill lives.
      expect(root!.startsWith(home)).toBe(true);
    }
  );
});
