import { homedir } from "node:os";
import { buildCanonicalSet } from "../harness-manifest.js";
import { defaultRepoRoot, readSkillLayout } from "../onboard.js";

export interface HarnessVersionCommandInput {
  flags: Record<string, unknown>;
}

export function handleHarnessVersionCommand(input: HarnessVersionCommandInput): unknown {
  // The content-addressed fingerprint of the harness this CLI would write.
  // Bake it into the deployed hub (`SERAI_HARNESS_BUNDLE`) so connected agents
  // can compare their local bundle against the live hub via /api/health.
  const repoRoot = input.flags.repoRoot ? String(input.flags.repoRoot) : defaultRepoRoot();
  try {
    const canonical = buildCanonicalSet(repoRoot, readSkillLayout(input.flags.homeDir ? String(input.flags.homeDir) : homedir()));
    return {
      release: canonical.release,
      bundleVersion: canonical.bundleVersion,
      artifacts: {
        skills: canonical.skillFiles.length,
        hooks: canonical.hooks.length,
        mcp: canonical.mcp.length,
        memory: 1
      }
    };
  } catch (error) {
    return { error: (error as Error).message };
  }
}
