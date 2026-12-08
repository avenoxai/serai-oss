import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { reconcileHarness } from "../harness-reconcile.js";
import { harnessSessionStartNudge } from "../harness-session-start.js";
import { loadInstalled, writeInstalled } from "../harness-state.js";
import { isProjectMemoryTarget, memoryBodyForTarget, readMemoryBlockBody, surfaceMemoryFiles, upsertSeraiBlock } from "../memory-blocks.js";
import type { OnboardSurface } from "../onboard.js";

/** Surfaces whose SessionStart adapter reports the harness state it finds in the home. */
export const L2_HARNESS_REPORTING_SURFACES: readonly string[] = ["claude-code", "codex", "hermes", "flowly"];

/** The installed harness a run's scratch home carries, pinned in the measured setup. */
export interface L2ScratchHarness {
  surface: string;
  /** Display label of the installed release. */
  release: string;
  /** Content-addressed fingerprint of the installed canonical set: the identity across invocations. */
  bundleVersion: string;
}

/**
 * Plant the connected-repo memory block (`AGENTS.md` for codex, `CLAUDE.md` for claude-code, the
 * block `hub connect` commits) into a cell repo. Project targets only: home-scoped memory belongs
 * to the scratch-home install. The harness counts a repo without it as drift, so without the block
 * every SessionStart in the cell reports the harness stale, which no connected agent sees.
 */
export function plantL2ConnectedRepoMemory(input: { homeDir: string; workdir: string; surface: string; repoRoot: string }): void {
  const body = readMemoryBlockBody(input.repoRoot);
  for (const target of surfaceMemoryFiles(input.homeDir, input.workdir, input.surface)) {
    if (!isProjectMemoryTarget(target)) continue;
    upsertSeraiBlock(target.path, memoryBodyForTarget(target.label, body), target.format);
  }
}

function withAutoUpdateOff<T>(run: () => T): T {
  const previous = process.env.SERAI_HARNESS_AUTOUPDATE;
  process.env.SERAI_HARNESS_AUTOUPDATE = "0";
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.SERAI_HARNESS_AUTOUPDATE;
    else process.env.SERAI_HARNESS_AUTOUPDATE = previous;
  }
}

/**
 * HUBREV-P1 delta D1: give a run's scratch home the current Serai harness for the run surface
 * (skills, hooks, MCP registration, home memory — what `hub update` installs), in the steady state
 * a connected agent is in after its client restarted. Then prove it is current with the adapter's
 * own detect-only verdict against a repo carrying the connected memory block: a hub cell must not
 * be told "Serai harness is stale", which no agent on a current install is told. A surface whose
 * adapter reports no harness state gets no install (undefined). A failed or non-current install
 * aborts before any agent spend.
 */
export function installL2ScratchHarness(input: { homeDir: string; surface: string; repoRoot: string }): L2ScratchHarness | undefined {
  if (!L2_HARNESS_REPORTING_SURFACES.includes(input.surface)) return undefined;
  const surface = input.surface as OnboardSurface;
  const probe = mkdtempSync(join(tmpdir(), "serai-l2-harness-probe-"));
  try {
    const reconcile = () => reconcileHarness({
      homeDir: input.homeDir,
      repoRoot: input.repoRoot,
      projectRoot: probe,
      surfaces: [surface],
      auto: false,
      backup: false,
      nowMs: Date.now(),
      rand: randomUUID().slice(0, 8),
      suppressRepoDocWrites: true,
      projectConnected: false
    });
    // Two passes, as two `hub update`s would: some home targets (claude-code's global CLAUDE.md)
    // exist only once the first pass has created their parent directory.
    let result = reconcile();
    if (result.outcome !== "failed") result = reconcile();
    if (result.outcome === "failed") {
      throw new Error(`bench-l2 run aborted before agent spend: installing the Serai harness into the scratch home failed for ${surface}.`);
    }
    // The restart `hub update` asks for has happened: a connected agent's client runs the new harness.
    const installed = loadInstalled(input.homeDir);
    if (installed?.pendingRestart) writeInstalled(input.homeDir, { ...installed, pendingRestart: false });
    plantL2ConnectedRepoMemory({ homeDir: input.homeDir, workdir: probe, surface, repoRoot: input.repoRoot });
    const verdict = withAutoUpdateOff(() => harnessSessionStartNudge(input.homeDir, probe, surface, undefined));
    if (verdict !== undefined) {
      throw new Error(
        `bench-l2 run aborted before agent spend: the scratch home's Serai harness is not current after install, ` +
        `so every hub cell would be told so: ${verdict}`
      );
    }
    return { surface, release: result.release, bundleVersion: loadInstalled(input.homeDir)?.bundleVersion ?? result.bundleVersion };
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}
