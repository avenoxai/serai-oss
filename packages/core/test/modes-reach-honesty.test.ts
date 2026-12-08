import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MODE_NAMES, SERAI_MODES, type ModeName } from "../src/modes.js";

const harnessSource = readFileSync(
  fileURLToPath(new URL("../src/harness-enforcement.ts", import.meta.url)),
  "utf8"
);
const webDaoSource = readFileSync(
  fileURLToPath(new URL("../../../apps/web/lib/dao/operating-mode.ts", import.meta.url)),
  "utf8"
);

function reachText(name: ModeName): string {
  const mode = SERAI_MODES[name];
  return [mode.description, mode.reach.governedTools, mode.reach.localAllowTools, mode.reach.guardExceptions]
    .join(" ")
    .toLowerCase();
}

describe("named mode reach stays honest about the filesystem hook", () => {
  it("anchors the local-allow wording to the native-tool branch after the local guard chain", () => {
    const guardIndex = harnessSource.search(/const guard = classifyLocalWriteGuard\(toolName, toolInput, config\b/);
    const nativeBranchIndex = harnessSource.indexOf("if (isAgentNativeLocalTool(toolName))");
    const localAllowIndex = harnessSource.indexOf('category: "local-allow"', nativeBranchIndex);

    expect(guardIndex).toBeGreaterThan(-1);
    expect(nativeBranchIndex).toBeGreaterThan(guardIndex);
    expect(localAllowIndex).toBeGreaterThan(nativeBranchIndex);

    for (const name of MODE_NAMES) {
      const text = reachText(name);
      expect(text, name).toContain("local-allow");
      expect(text, name).toContain("secret-file");
      expect(text, name).toContain("memory");
      expect(text, name).toContain("skill");
    }
  });

  it("projects structured reach into the claimed web DAO active-mode view", () => {
    expect(webDaoSource).toContain("reach: SeraiModeReach");
    expect(webDaoSource).toContain("reach: SERAI_MODES[primaryMode].reach");
  });
});
