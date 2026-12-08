import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { executeHermesSkillHostTransition, hermesSkillPendingFingerprint } from "../src/hermes-skill-host.js";

const homes: string[] = [];

function writePython(root: string, path: string, content: string): void {
  const target = join(root, path);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, content, "utf8");
}

function createHermesProtocolFixture(): { homeDir: string; hermesHome: string; agentRoot: string } {
  const homeDir = mkdtempSync(join(tmpdir(), "serai-hermes-host-test-"));
  homes.push(homeDir);
  const hermesHome = join(homeDir, ".hermes");
  const agentRoot = join(hermesHome, "hermes-agent");
  writePython(agentRoot, "tools/__init__.py", "");
  writePython(agentRoot, "tools/write_approval.py", `
import json
import os
from pathlib import Path
SKILLS = "skills"
def _path(pending_id):
    return Path(os.environ["HERMES_HOME"]) / "pending" / "skills" / f"{pending_id}.json"
def get_pending(_subsystem, pending_id):
    path = _path(pending_id)
    return json.loads(path.read_text()) if path.is_file() else None
def discard_pending(_subsystem, pending_id):
    path = _path(pending_id)
    if not path.is_file(): return False
    path.unlink()
    return True
`);
  writePython(agentRoot, "tools/skill_manager_tool.py", `
import json
import os
from pathlib import Path
from tools import write_approval as wa
def _skills(): return Path(os.environ["HERMES_HOME"]) / "skills"
def _find_skill(name):
    path = _skills() / name
    return {"path": path} if (path / "SKILL.md").is_file() else None
def apply_skill_pending(payload, origin=None):
    path = _skills() / payload["name"]
    path.mkdir(parents=True, exist_ok=True)
    if payload["action"] == "delete":
        (path / "SKILL.md").unlink(missing_ok=True)
    else:
        (path / "SKILL.md").write_text(payload["content"])
    return json.dumps({"success": True, "origin": origin})
def reject_skill_pending(pending_id): return wa.discard_pending(wa.SKILLS, pending_id)
`);
  return { homeDir, hermesHome, agentRoot };
}

function stage(
  hermesHome: string,
  pendingId: string,
  payload: Record<string, unknown>,
  origin = "background_review"
): string {
  const root = join(hermesHome, "pending", "skills");
  mkdirSync(root, { recursive: true });
  const path = join(root, `${pendingId}.json`);
  writeFileSync(path, JSON.stringify({
    id: pendingId,
    subsystem: "skills",
    action: payload.action,
    origin,
    payload
  }), "utf8");
  return path;
}

function fingerprint(pendingId: string, payload: Record<string, unknown>, origin = "background_review"): string {
  return hermesSkillPendingFingerprint({
    id: pendingId,
    subsystem: "skills",
    action: payload.action,
    origin,
    payload
  });
}

afterEach(() => {
  delete process.env.SERAI_HERMES_AGENT_ROOT;
  delete process.env.HERMES_HOME;
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("executeHermesSkillHostTransition", () => {
  it("applies through the Hermes protocol and reconciles an already-applied hash", async () => {
    const { homeDir, hermesHome, agentRoot } = createHermesProtocolFixture();
    process.env.SERAI_HERMES_AGENT_ROOT = agentRoot;
    process.env.HERMES_HOME = hermesHome;
    const pendingId = "a1b2c3d4";
    const content = "---\nname: host-test\ndescription: Host test\n---\n\n# Host test\n";
    const expectedContentHash = createHash("sha256").update(content).digest("hex");
    const payload = { action: "create", name: "host-test", content };
    const pendingPath = stage(hermesHome, pendingId, payload);
    const transition = {
      decision: "apply" as const,
      homeDir,
      pendingId,
      pendingFingerprint: fingerprint(pendingId, payload),
      skillName: "host-test",
      expectedContentHash
    };

    const applied = await executeHermesSkillHostTransition(transition);
    stage(hermesHome, pendingId, payload);
    const recovered = await executeHermesSkillHostTransition(transition);

    expect(applied).toMatchObject({
      success: true,
      pendingFound: true,
      pendingRemoved: true,
      observedContentHash: expectedContentHash
    });
    expect(recovered).toMatchObject({
      success: true,
      alreadyApplied: true,
      pendingFound: true,
      pendingRemoved: true,
      observedContentHash: expectedContentHash
    });
    expect(existsSync(pendingPath)).toBe(false);
  });

  it("rejects by calling the native discard protocol without writing a skill", async () => {
    const { homeDir, hermesHome, agentRoot } = createHermesProtocolFixture();
    process.env.SERAI_HERMES_AGENT_ROOT = agentRoot;
    process.env.HERMES_HOME = hermesHome;
    const pendingId = "b1c2d3e4";
    const payload = {
      action: "create",
      name: "host-reject",
      content: "---\nname: host-reject\ndescription: Reject\n---\n"
    };
    const pendingPath = stage(hermesHome, pendingId, payload);

    const result = await executeHermesSkillHostTransition({
      decision: "reject",
      homeDir,
      pendingId,
      pendingFingerprint: fingerprint(pendingId, payload),
      skillName: "host-reject"
    });

    expect(result).toMatchObject({ success: true, pendingFound: true, pendingRemoved: true });
    expect(existsSync(pendingPath)).toBe(false);
    expect(existsSync(join(hermesHome, "skills", "host-reject", "SKILL.md"))).toBe(false);
  });

  it.each(["apply", "reject"] as const)("refuses to %s a same-id replacement after approval", async (decision) => {
    const { homeDir, hermesHome, agentRoot } = createHermesProtocolFixture();
    process.env.SERAI_HERMES_AGENT_ROOT = agentRoot;
    process.env.HERMES_HOME = hermesHome;
    const pendingId = "c1d2e3f4";
    const approved = {
      action: "create",
      name: "host-race",
      content: "---\nname: host-race\ndescription: Approved\n---\n"
    };
    const approvedFingerprint = fingerprint(pendingId, approved);
    stage(hermesHome, pendingId, {
      ...approved,
      content: "---\nname: host-race\ndescription: Replaced\n---\n"
    });

    const result = await executeHermesSkillHostTransition({
      decision,
      homeDir,
      pendingId,
      pendingFingerprint: approvedFingerprint,
      skillName: "host-race"
    });

    expect(result).toMatchObject({
      success: false,
      pendingFound: true,
      pendingRemoved: false,
      error: "pending record fingerprint changed after approval"
    });
    expect(existsSync(join(hermesHome, "pending", "skills", `${pendingId}.json`))).toBe(true);
    expect(existsSync(join(hermesHome, "skills", "host-race", "SKILL.md"))).toBe(false);
  });
});
