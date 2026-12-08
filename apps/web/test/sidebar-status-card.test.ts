import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("SidebarStatusCard polling contract", () => {
  it("uses a cached health fetch and avoids polling while collapsed", async () => {
    const source = await readFile(resolve(appRoot, "components/app-shell/sidebar-status-card.tsx"), "utf8");
    expect(source).toContain("HEALTH_CACHE_TTL_MS");
    expect(source).toContain("inflightHealth");
    expect(source).toContain("useHealth(!collapsed)");
    expect(source).toContain("const HEALTH_POLL_MS = 120_000");
  });

  it("shows only live health signals, never hardcoded workspace usage", async () => {
    const source = await readFile(resolve(appRoot, "components/app-shell/sidebar-status-card.tsx"), "utf8");
    expect(source).toContain("Hub API reachable");
    expect(source).toContain("Only live health and sync status are shown here.");
    expect(source).not.toContain("workspacePlan");
    expect(source).not.toContain("UsageRow");
  });
});
