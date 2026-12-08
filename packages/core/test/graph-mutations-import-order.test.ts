import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));

describe("graph mutation handler import order", () => {
  it.each(["connectors", "governance", "goals", "intake"])("imports %s first in a fresh process with shared error identity", (domain) => {
    const home = mkdtempSync(join(tmpdir(), "serai-graph-import-order-"));
    try {
      const handlerUrl = new URL(`../src/graph-mutations/handlers-${domain}.ts`, import.meta.url).href;
      const entryUrl = new URL("../src/graph-mutations.ts", import.meta.url).href;
      const errorsUrl = new URL("../src/graph-mutations/errors.ts", import.meta.url).href;
      const script = `
        import assert from "node:assert/strict";
        await import(${JSON.stringify(handlerUrl)});
        const entry = await import(${JSON.stringify(entryUrl)});
        const leaf = await import(${JSON.stringify(errorsUrl)});
        const args = {
          GraphMutationConflictError: ["resource-1", "parent-1", "head-1"],
          GraphMutationValidationError: ["brief", ["Run brief is required."]],
          GraphMutationAccessError: ["start_run", "operator"]
        };
        for (const [name, values] of Object.entries(args)) {
          assert.equal(entry[name], leaf[name]);
          assert(new entry[name](...values) instanceof leaf[name]);
          assert(new leaf[name](...values) instanceof entry[name]);
        }
      `;
      const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
        cwd: packageRoot,
        env: { ...process.env, HOME: home, IGNORE_DOTENV: "1", SERAI_RUNTIME_MODE: "demo" },
        encoding: "utf8",
        timeout: 15_000
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
