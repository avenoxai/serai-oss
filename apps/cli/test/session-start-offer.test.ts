import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderHarnessContext } from "@serai/core";
import { describe, expect, it } from "vitest";
import { sessionStartOfferForUnboundRepo, UNBOUND_REPO_SESSION_START_OFFER } from "../src/offered-repos.js";

// Anchor the source read to this file's own location: a suite launched from any
// cwd other than apps/cli must read the same src/index.ts.
const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const indexSource = readFileSync(resolve(cliRoot, "src/index.ts"), "utf8");

describe("SessionStart unbound repo offer", () => {
  it("emits the exact offer line through additionalContext once per repo", () => {
    // The offer ledger is written under this fixture home (`<home>/.serai/offered.json`),
    // never the operator's real ~/.serai; remove it so a suite run leaks no fixture dirs.
    const home = mkdtempSync(join(tmpdir(), "serai-session-offer-home-"));
    try {
      const root = resolve(home, "repo");

      const firstLine = sessionStartOfferForUnboundRepo(root, home);
      expect(firstLine).toBe(UNBOUND_REPO_SESSION_START_OFFER);
      expect(renderHarnessContext("SessionStart", firstLine ?? "")).toEqual({
        stdout: `${JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: UNBOUND_REPO_SESSION_START_OFFER } })}\n`,
        exitCode: 0
      });

      expect(sessionStartOfferForUnboundRepo(root, home)).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("is wired only for unbound SessionStart before the bound dispatch path", () => {
    const unboundGuard = indexSource.indexOf("if (binding.state === \"unbound\")");
    // The harness call passes `{ record: !preview }` (a SessionStart preview must not consume the
    // one-time offer), so locate it by the call's leading arguments; the ordering is what is pinned.
    const offerCall = indexSource.indexOf("sessionStartOfferForUnboundRepo(binding.root, home,");
    // The dispatch call now spreads `bootstrapFlags` (W0.2 revise round 1 threads the harness
    // auto-update verdict through to the handler), so locate it by the call shape rather than by
    // the old single-argument literal. The ORDERING invariant this test exists for is unchanged.
    const dispatchCall = indexSource.indexOf("this.dispatch(command, normalizeRuntimeFlags({");

    expect(unboundGuard).toBeGreaterThan(-1);
    expect(offerCall).toBeGreaterThan(unboundGuard);
    expect(dispatchCall).toBeGreaterThan(offerCall);
  });
});
