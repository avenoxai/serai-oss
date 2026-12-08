import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadSecureHostCommandConfig } from "../src/host-command-runtime.js";
import { afterEach, describe, expect, it } from "vitest";
import { requireExportedPath } from "./helpers/public-export-absent.js";
import { secureFixtureBase } from "./helpers/secure-fixture-base.js";

const repoRoot = join(import.meta.dirname, "..", "..", "..");
const fixtureRoots: string[] = [];
const examplePath = "host-command.config.example.json";

afterEach(() => {
  for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("host-command secure-config example", () => {
  it("loads through the real secure-config parser from an owner-only fixture", async (context) => {
    requireExportedPath(context, examplePath);
    const fixtureRoot = mkdtempSync(join(secureFixtureBase(), "config-"));
    fixtureRoots.push(fixtureRoot);
    chmodSync(fixtureRoot, 0o700);
    const fixturePath = join(fixtureRoot, "host-command.json");
    copyFileSync(join(repoRoot, "host-command.config.example.json"), fixturePath);
    chmodSync(fixturePath, 0o600);

    // The CLI module re-exports this exact parser. Exercise its real filesystem security
    // checks directly rather than paying for pnpm + tsx + the entire core barrel in a child.
    const config = await loadSecureHostCommandConfig({ configPath: fixturePath });
    expect({
      resolverId: config.profiles[0]?.resolverId,
      enabled: config.profiles[0]?.enabled,
      allowRawIndexDefinitions: config.profiles[0]?.allowRawIndexDefinitions,
      credentialSlots: config.profiles[0]?.credentialSlots?.map((slot) => slot.slot)
    }).toEqual({
      resolverId: "db-cost-snapshot-v1",
      enabled: false,
      allowRawIndexDefinitions: false,
      credentialSlots: ["project-ref", "access-token"]
    });
  });

  it("shows that the executable pin must name a resolved real path and its hash", (context) => {
    requireExportedPath(context, examplePath);
    const profile = JSON.parse(readFileSync(join(repoRoot, "host-command.config.example.json"), "utf8")) as {
      profiles: Array<{ executablePath: string; executableSha256: string }>;
    };
    expect(profile.profiles[0]?.executablePath).toContain("/RESOLVED/REAL/PATH/");
    expect(profile.profiles[0]?.executableSha256).toMatch(/^[a-f0-9]{64}$/);
  });
});
