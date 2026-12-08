import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDemoDataset, persistMirrorSnapshot } from "@serai/core";

import { parseJson, runHub } from "./cli-subprocess-helpers.js";
import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

useSpawnSuiteTimeouts();

// A read served from the local mirror tells a human so on its last line, because the rows above it
// may be as old as the snapshot. `--json` carries the same two facts in the `hydration` envelope
// instead, and a read that did not come from the mirror says nothing.
describe("mirror-served read: human 'Mirror snapshot' line (spawned CLI)", () => {
  const SNAPSHOT_LINE = /^Mirror snapshot: synced (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) \((\d+) ms old\)\.$/;
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function boundRepoWithSnapshot(): { root: string; cacheDir: string; syncedAt: string } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-cli-mirror-line-")));
    roots.push(root);
    const cacheDir = join(root, "cache");
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(join(root, ".serai"), { recursive: true });
    writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({
      schemaVersion: 1,
      workspace: "ws_demo",
      project: "proj_serai"
    }));
    const header = persistMirrorSnapshot(cacheDir, createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_serai" });
    return { root, cacheDir, syncedAt: header.syncedAt };
  }

  const mirrorEnv = (cacheDir: string, extra: Record<string, string> = {}) => ({
    SERAI_CONTEXT_CACHE_PATH: "",
    SERAI_CACHE_DIR: cacheDir,
    SERAI_RUNTIME_MODE: "",
    SERAI_STORE_MODE: "mirror",
    ...extra
  });

  const outputLines = (stdout: string) => stdout.split("\n").filter((line) => line.length > 0);

  it("ends a human read with one line naming the snapshot's sync time and age", async () => {
    const { root, cacheDir, syncedAt } = boundRepoWithSnapshot();
    const startedAt = Date.now();

    const result = await runHub(["receipts"], mirrorEnv(cacheDir), "", root);

    expect(result.code).toBe(0);
    const lines = outputLines(result.stdout);
    const snapshotLines = lines.filter((line) => line.startsWith("Mirror snapshot:"));
    expect(snapshotLines).toHaveLength(1);
    // After the rendered rows, so it is the last thing read.
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.at(-1)).toBe(snapshotLines[0]);
    const match = SNAPSHOT_LINE.exec(snapshotLines[0]!);
    expect(match).not.toBeNull();
    expect(match![1]).toBe(syncedAt);
    // The age is measured from the snapshot's own stamp to the child's clock.
    const ageMs = Number(match![2]);
    expect(ageMs).toBeGreaterThanOrEqual(0);
    expect(ageMs).toBeLessThanOrEqual(Date.now() - Date.parse(syncedAt));
    expect(Date.parse(syncedAt) + ageMs).toBeGreaterThanOrEqual(startedAt - 1);
  });

  it("puts the same facts in the --json hydration envelope and prints no line", async () => {
    const { root, cacheDir, syncedAt } = boundRepoWithSnapshot();

    const result = await runHub(["receipts", "--json"], mirrorEnv(cacheDir), "", root);

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("Mirror snapshot:");
    const hydration = (parseJson(result.stdout) as { hydration: { servedFrom: string; syncedAt: string; snapshotAgeMs: number } }).hydration;
    expect(hydration).toMatchObject({ servedFrom: "mirror", syncedAt });
    expect(Number.isInteger(hydration.snapshotAgeMs)).toBe(true);
    expect(hydration.snapshotAgeMs).toBeGreaterThanOrEqual(0);
  });

  it.each([
    ["mirror reads are switched off", { SERAI_CLI_MIRROR_READS: "0" }],
    ["the snapshot is older than the read window", { SERAI_CLI_MIRROR_TTL_MS: "0" }]
  ])("prints no line when %s", async (_label, extra) => {
    const { root, cacheDir } = boundRepoWithSnapshot();

    const result = await runHub(["receipts"], mirrorEnv(cacheDir, extra), "", root);

    // Still a successful human read with rows; only the freshness line is absent.
    expect(result.code).toBe(0);
    expect(outputLines(result.stdout).length).toBeGreaterThan(1);
    expect(result.stdout).not.toContain("Mirror snapshot:");
  });
});
