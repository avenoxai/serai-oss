import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hermesHomeDir } from "./skill-roots.js";

export interface HermesSkillHostTransition {
  decision: "apply" | "reject";
  homeDir: string;
  /** Host `HERMES_HOME` selection, captured by the entry point (never read from ambient env here). */
  hermesHome?: string;
  pendingId: string;
  pendingFingerprint: string;
  skillName: string;
  expectedContentHash?: string;
}

export interface HermesSkillHostTransitionResult {
  success: boolean;
  pendingFound: boolean;
  pendingRemoved: boolean;
  alreadyApplied?: boolean;
  alreadyRejected?: boolean;
  observedContentHash?: string;
  error?: string;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    return `{${Object.keys(source)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(source[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function hermesSkillPendingFingerprint(record: {
  id: unknown;
  subsystem: unknown;
  action: unknown;
  origin: unknown;
  payload: unknown;
}): string {
  return createHash("sha256").update(canonicalJson({
    id: record.id,
    subsystem: record.subsystem,
    action: record.action,
    origin: record.origin,
    payload: record.payload
  })).digest("hex");
}

const PYTHON_TRANSITION = String.raw`
import hashlib
import json
import os
import re
import sys
from pathlib import Path

request = json.load(sys.stdin)
agent_root = Path(sys.argv[1]).resolve()
hermes_home = Path(sys.argv[2]).resolve()
os.environ["HERMES_HOME"] = str(hermes_home)
sys.path.insert(0, str(agent_root))

from tools import write_approval as wa
from tools.skill_manager_tool import _find_skill, apply_skill_pending, reject_skill_pending

pending_id = request.get("pendingId", "")
if not re.fullmatch(r"[0-9a-f]{8}", pending_id):
    raise ValueError("invalid pending id")
name = request.get("skillName", "")
expected = request.get("expectedContentHash") or None
expected_pending_fingerprint = request.get("pendingFingerprint", "")
expected_pending_file_hash = request.get("pendingFileHash") or None
pending_path = hermes_home / "pending" / "skills" / f"{pending_id}.json"


def pending_file_matches():
    if not expected_pending_file_hash or not pending_path.is_file():
        return False
    return hashlib.sha256(pending_path.read_bytes()).hexdigest() == expected_pending_file_hash


def observe():
    found = _find_skill(name)
    if not found:
        return None
    path = Path(found["path"]) / "SKILL.md"
    if not path.is_file():
        return None
    return hashlib.sha256(path.read_bytes()).hexdigest()


rec = wa.get_pending(wa.SKILLS, pending_id)
pending_found = rec is not None
if pending_found and (not re.fullmatch(r"[0-9a-f]{64}", expected_pending_fingerprint) or not pending_file_matches()):
    print(json.dumps({
        "success": False,
        "pendingFound": True,
        "pendingRemoved": False,
        "error": "pending record fingerprint changed after approval",
    }))
    raise SystemExit(0)
if request.get("decision") == "reject":
    removed = reject_skill_pending(pending_id) if rec else False
    print(json.dumps({
        "success": True,
        "pendingFound": pending_found,
        "pendingRemoved": removed or not pending_found,
        "alreadyRejected": not pending_found,
    }))
    raise SystemExit(0)

before_hash = observe()
if expected and before_hash == expected:
    removed = reject_skill_pending(pending_id) if rec else False
    print(json.dumps({
        "success": True,
        "pendingFound": pending_found,
        "pendingRemoved": removed or not pending_found,
        "alreadyApplied": True,
        "observedContentHash": before_hash,
    }))
    raise SystemExit(0)
if rec is None:
    print(json.dumps({
        "success": False,
        "pendingFound": False,
        "pendingRemoved": True,
        "observedContentHash": before_hash,
        "error": "pending record missing and local content does not match the approved hash",
    }))
    raise SystemExit(0)

raw = apply_skill_pending(rec.get("payload", {}), origin=rec.get("origin"))
result = json.loads(raw)
after_hash = observe()
success = bool(result.get("success")) and (not expected or after_hash == expected)
removed = reject_skill_pending(pending_id) if success else False
error = result.get("error") or result.get("message") if not success else None
print(json.dumps({
    "success": success,
    "pendingFound": True,
    "pendingRemoved": removed,
    "alreadyApplied": False,
    "observedContentHash": after_hash,
    "error": str(error)[:500] if error else None,
}))
`;

export async function executeHermesSkillHostTransition(
  transition: HermesSkillHostTransition
): Promise<HermesSkillHostTransitionResult> {
  // One authority for the home (issue #249): an explicit homeDir is a boundary the ambient
  // HERMES_HOME must not escape, so the selection arrives on the transition, validated here.
  const hermesHome = hermesHomeDir(transition.homeDir, transition);
  const agentRoot = process.env.SERAI_HERMES_AGENT_ROOT?.trim() || join(hermesHome, "hermes-agent");
  const python = process.env.SERAI_HERMES_PYTHON?.trim() || "python3";
  const pendingPath = join(hermesHome, "pending", "skills", `${transition.pendingId}.json`);
  let pendingFileHash: string | undefined;
  try {
    const pendingBytes = readFileSync(pendingPath);
    const pending = JSON.parse(pendingBytes.toString("utf8")) as Record<string, unknown>;
    const observedFingerprint = hermesSkillPendingFingerprint({
      id: pending.id,
      subsystem: pending.subsystem,
      action: pending.action,
      origin: pending.origin,
      payload: pending.payload
    });
    if (observedFingerprint !== transition.pendingFingerprint) {
      return {
        success: false,
        pendingFound: true,
        pendingRemoved: false,
        error: "pending record fingerprint changed after approval"
      };
    }
    pendingFileHash = createHash("sha256").update(pendingBytes).digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        success: false,
        pendingFound: true,
        pendingRemoved: false,
        error: "pending record cannot be verified against its approved fingerprint"
      };
    }
  }
  const result = spawnSync(python, ["-c", PYTHON_TRANSITION, agentRoot, hermesHome], {
    input: JSON.stringify({
      decision: transition.decision,
      pendingId: transition.pendingId,
      pendingFingerprint: transition.pendingFingerprint,
      pendingFileHash,
      skillName: transition.skillName,
      expectedContentHash: transition.expectedContentHash
    }),
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, HERMES_HOME: hermesHome }
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const diagnostic = (result.stderr || result.stdout || `python exited ${result.status}`).trim().slice(0, 500);
    throw new Error(`Hermes pending transition failed: ${diagnostic}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout.trim()) as unknown;
  } catch {
    throw new Error("Hermes pending transition returned malformed JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Hermes pending transition returned an invalid result");
  }
  const value = parsed as Record<string, unknown>;
  return {
    success: value.success === true,
    pendingFound: value.pendingFound === true,
    pendingRemoved: value.pendingRemoved === true,
    alreadyApplied: value.alreadyApplied === true || undefined,
    alreadyRejected: value.alreadyRejected === true || undefined,
    observedContentHash: typeof value.observedContentHash === "string" ? value.observedContentHash : undefined,
    error: typeof value.error === "string" ? value.error : undefined
  };
}
