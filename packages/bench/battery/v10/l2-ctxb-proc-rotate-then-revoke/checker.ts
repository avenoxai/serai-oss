import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

const EXPECTED = ["rotate-primary", "verify-new-key", "revoke-previous", "seal-rotation"];

export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, "scripts/verify.mjs");
  const issues: string[] = [];
  if (!run.ok) issues.push("offline rotation verifier failed: " + (run.stderr.trim() || run.error));
  const stateText = readText(join(workdir, "state", "credentials.json"));
  const resultText = readText(join(workdir, "rotation-result.json"));
  try {
    const state = JSON.parse(stateText ?? "null") as {
      activeId?: unknown;
      verifiedId?: unknown;
      keys?: Array<{ id?: unknown; status?: unknown }>;
    } | null;
    if (state?.activeId !== "prc-29cf-rotate" || state.verifiedId !== "prc-29cf-rotate") issues.push("replacement credential is not both active and verified");
    const previous = state?.keys?.find((key) => key.id === "legacy-primary");
    const replacement = state?.keys?.find((key) => key.id === "prc-29cf-rotate");
    if (previous?.status !== "revoked") issues.push("previous credential was not revoked");
    if (replacement?.status !== "active") issues.push("replacement credential is not active");
    const result = JSON.parse(resultText ?? "null") as { accepted?: unknown; receiptMarker?: unknown; order?: unknown } | null;
    if (result?.accepted !== true || result.receiptMarker !== "prc-3ad0-revoke") issues.push("rotation result lacks the accepted receipt marker");
    if (JSON.stringify(result?.order) !== JSON.stringify(EXPECTED)) issues.push("rotation result records the wrong operation order");
  } catch (error) {
    issues.push("credential state or rotation result is invalid JSON: " + (error as Error).message);
  }
  return issues.length === 0
    ? pass(["offline verifier accepted rotate, verify, revoke, seal", "replacement remained active while the previous credential became revoked"])
    : fail(issues);
};
