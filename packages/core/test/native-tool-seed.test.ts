import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { buildNativeFirstRunTools } from "../src/agent-enrollment.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
// scripts/deploy.sh is a private host-operations script excluded from the public export.
const deployScriptPath = resolve(repoRoot, "scripts", "deploy.sh");
const DEPLOY_SCRIPT_ABSENT = "scripts/deploy.sh is a private host-operations script excluded from the public export";

describe("native tool catalog command", () => {
  it("keeps the README first-run count aligned with the local enrollment seed", () => {
    const readme = readFileSync(resolve(repoRoot, "README.md"), "utf8");
    const firstRunTools = buildNativeFirstRunTools("ws_readme_contract");

    const countWords = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
    const names = firstRunTools.map((tool) => tool.name);

    expect(firstRunTools.length).toBeGreaterThan(0);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("hub.get_context");
    // The README spells the count out; a seed change must move the prose in the same patch.
    expect(countWords[firstRunTools.length]).toBeDefined();
    expect(readme).toContain(`beyond the ${countWords[firstRunTools.length]} first-run tools`);
    const otherCounts = countWords.filter((_, index) => index !== firstRunTools.length);
    for (const word of otherCounts) {
      expect(readme).not.toContain(`beyond the ${word} first-run tools`);
    }
  });

  it("exposes one deliberate reconciler and retires both legacy writers", () => {
    const packageJson = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(packageJson.scripts?.["catalog:reconcile"]).toContain("reconcile-native-tool-catalog.ts");
    expect(packageJson.scripts?.test).not.toContain("reconcile-tool-catalog.test.mjs");
    expect(existsSync(resolve(repoRoot, "scripts", "reconcile-native-tool-catalog.ts"))).toBe(true);
    expect(existsSync(resolve(repoRoot, "scripts", "reconcile-tool-catalog.mjs"))).toBe(false);
    expect(existsSync(resolve(repoRoot, "scripts", "reconcile-tool-catalog.test.mjs"))).toBe(false);
    expect(existsSync(resolve(repoRoot, "scripts", "seed-native-tools.mjs"))).toBe(false);
  });

  it("runs the deliberate reconciler as the deploy precheck", (context) => {
    context.skip(!existsSync(deployScriptPath), DEPLOY_SCRIPT_ABSENT);
    const deployScript = readFileSync(deployScriptPath, "utf8");
    expect(deployScript).toContain(
      "pnpm --filter @serai/core exec tsx ../../scripts/reconcile-native-tool-catalog.ts --check"
    );
    expect(deployScript).not.toContain("reconcile-tool-catalog.mjs");
  });
});
