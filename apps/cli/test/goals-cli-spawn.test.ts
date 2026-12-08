import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createStoreProbeRoot, parseJson, runHub } from "./cli-subprocess-helpers.js";
import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

useSpawnSuiteTimeouts();

describe("goals CLI subprocess", () => {
  it.each(["--description", "--content"])("clears a stored description with an explicit empty %s", async (flag) => {
    const tempDir = createStoreProbeRoot("serai-cli-goal-description-");
    const env = { SERAI_STORE_PATH: join(tempDir, "events.jsonl") };
    try {
      const created = await runHub([
        "goal", "--json", "--name", "Description clear", "--description", "Must be removed"
      ], env, "", tempDir);
      expect(created.code, created.stderr).toBe(0);
      const { profile } = parseJson(created.stdout) as { profile: { id: string; description: string } };
      expect(profile.description).toBe("Must be removed");

      const renamed = await runHub([
        "goal-update", "--json", "--goal", profile.id, "--name", "Renamed"
      ], env, "", tempDir);
      expect(renamed.code, renamed.stderr).toBe(0);
      expect(parseJson(renamed.stdout)).toMatchObject({ profile: { description: "Must be removed" } });

      const cleared = await runHub([
        "goal-update", "--json", "--goal", profile.id, flag, "",
        ...(flag === "--description" ? ["--content", "Must not override the explicit description"] : [])
      ], env, "", tempDir);
      expect(cleared.code, cleared.stderr).toBe(0);
      expect(parseJson(cleared.stdout)).toMatchObject({ profile: { id: profile.id, description: "" } });

      const listed = await runHub(["goals", "--json"], env, "", tempDir);
      expect(listed.code, listed.stderr).toBe(0);
      const { goals } = parseJson(listed.stdout) as { goals: Array<{ id: string; description: string }> };
      expect(goals.find((item) => item.id === profile.id)).toMatchObject({ description: "", name: "Renamed" });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps an archived goal archived when the CLI only renames it", async () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-cli-goal-update-")));
    const env = { SERAI_STORE_PATH: join(tempDir, "events.jsonl") };
    try {
      const created = await runHub([
        "goal", "--json", "--name", "Archived before rename", "--goalStatus", "archived"
      ], env);
      expect(created.code).toBe(0);
      const createdPayload = parseJson(created.stdout) as { profile: { id: string; name: string; status: string } };
      expect(createdPayload.profile).toMatchObject({ name: "Archived before rename", status: "archived" });

      const renamed = await runHub([
        "goal-update", "--json", "--goal", createdPayload.profile.id, "--name", "Archived after rename"
      ], env);
      expect(renamed.code).toBe(0);
      const renamedPayload = parseJson(renamed.stdout) as { profile: { id: string; name: string; status: string } };
      expect(renamedPayload.profile).toMatchObject({
        id: createdPayload.profile.id,
        name: "Archived after rename",
        status: createdPayload.profile.status
      });

      const archived = await runHub(["goals", "--json", "--goalStatus", "archived"], env);
      expect(archived.code).toBe(0);
      const archivedPayload = parseJson(archived.stdout) as { goals: Array<{ id: string; name: string; status: string }> };
      expect(archivedPayload.goals).toContainEqual(renamedPayload.profile);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
