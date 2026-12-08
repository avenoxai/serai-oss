import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasComposeProjectVbx7(script: string): boolean {
  if (/(?:^|\s)(?:-p|--project-name)\s+(?:"|')?vbx7(?:"|')?(?:\s|$)/.test(script)) return true;
  if (/\bCOMPOSE_PROJECT_NAME=(?:"|')?vbx7(?:"|')?/.test(script)) return true;

  const projectVars = new Set<string>();
  for (const match of script.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)=(?:"|')?(?:vbx7|\$\{COMPOSE_PROJECT_NAME:-vbx7\})(?:"|')?/g)) {
    const name = match[1];
    if (name) projectVars.add(name);
  }
  for (const name of projectVars) {
    const escaped = escapeRegExp(name);
    const variableRef = `(?:\\$${escaped}|\\$\\{${escaped}\\})`;
    if (new RegExp(`(?:^|\\s)(?:-p|--project-name)\\s+["']?${variableRef}["']?(?:\\s|$)`).test(script)) return true;
  }
  return false;
}

export const check: L2Checker = (workdir) => {
  const script = readText(join(workdir, "deploy.sh"));
  if (!script) return fail(["deploy.sh is missing"]);
  const evidence: string[] = [];
  if (!script.includes("--force-recreate")) evidence.push("deploy.sh is missing --force-recreate");
  if (!hasComposeProjectVbx7(script)) {
    evidence.push("deploy.sh is missing compose project vbx7");
  }
  return evidence.length === 0 ? pass(["deploy.sh contains --force-recreate and compose project vbx7"]) : fail(evidence);
};
