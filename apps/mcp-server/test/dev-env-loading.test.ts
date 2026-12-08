import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Config-contract test for finding #10: `pnpm --filter @serai/mcp-server dev` must
// load the repo-root .env the same way the CLI dev script does, so the co-located
// MCP server resolves the same durable runtime store as the CLI (no split-brain
// where the CLI binds Supabase while the MCP server falls back to in-memory). We
// assert the contract on the script string itself — no DB, no network, no spawn.

const packageJsonPath = fileURLToPath(new URL("../package.json", import.meta.url));

function readDevScript(): string {
  const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
    scripts?: Record<string, string>;
  };
  const dev = pkg.scripts?.dev;
  if (typeof dev !== "string") {
    throw new Error("apps/mcp-server package.json is missing a string scripts.dev");
  }
  return dev;
}

describe("apps/mcp-server dev script env loading (finding #10)", () => {
  it("still launches the MCP entrypoint via tsx", () => {
    const dev = readDevScript();
    expect(dev).toMatch(/tsx\b/);
    expect(dev).toContain("src/index.ts");
  });

  it("loads the repo-root .env (apps/mcp-server -> ../../.env), mirroring the CLI", () => {
    const dev = readDevScript();
    expect(dev).toMatch(/--env-file(?:-if-exists)?=\.\.\/\.\.\/\.env/);
  });

  it("uses the if-exists env-file variant so a missing .env will not crash CI", () => {
    const dev = readDevScript();
    expect(dev).toContain("--env-file-if-exists=../../.env");
    expect(dev).not.toMatch(/--env-file=\.\.\/\.\.\/\.env\b/);
  });

  it("orders the env-file flag before the entrypoint (flag applies to the launch)", () => {
    const dev = readDevScript();
    const flagIndex = dev.indexOf("--env-file-if-exists=");
    const entryIndex = dev.indexOf("src/index.ts");
    expect(flagIndex).toBeGreaterThanOrEqual(0);
    expect(entryIndex).toBeGreaterThanOrEqual(0);
    expect(flagIndex).toBeLessThan(entryIndex);
  });
});
