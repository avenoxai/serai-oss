import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createStoreProbeRoot, parseJson, runHub } from "./cli-subprocess-helpers.js";

describe("timeline CLI surface filters", () => {
  it.each(["run-timeline", "policy-timeline"])("%s does not hide a known run behind the invoking surface default", async (command) => {
    const root = createStoreProbeRoot("serai-timeline-surface-");
    const env = { SERAI_STORE_PATH: join(root, "events.jsonl") };
    const secret = ["sk", "FAKE_TEST_TOKEN_timeline_surface_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    try {
      const started = await runHub([
        "run-start", "--json", "--surface", "claude-code", "--title", "Cross-surface timeline",
        "--input", JSON.stringify({ visible: "yes", token: secret })
      ], env, "", root);
      expect(started.code, started.stderr || started.stdout).toBe(0);
      const { run, event } = parseJson(started.stdout) as {
        run: { id: string };
        event: { id: string; surface: string };
      };
      expect(event.surface).toBe("claude-code");

      const read = await runHub([command, "--json", "--runId", run.id], env, "", root);
      expect(read.code, read.stderr || read.stdout).toBe(0);
      expect(parseJson(read.stdout)).toMatchObject({
        timeline: { items: [expect.objectContaining({ id: event.id, surface: "claude-code" })] }
      });
      expect(read.stdout).not.toContain(secret);

      // Both accepted spellings still select exactly the surface the operator requested.
      for (const [surfaceFlags, expectedIds] of [
        [["--surface", "codex"], []],
        [["--surface=claude-code"], [event.id]],
        // oclif consumes the first `--` as --subject's string value, not as a terminator.
        [["--subject", "--", "--surface", "codex"], []]
      ] as const) {
        const filtered = await runHub([command, "--json", "--runId", run.id, ...surfaceFlags], env, "", root);
        expect(filtered.code, filtered.stderr || filtered.stdout).toBe(0);
        const payload = parseJson(filtered.stdout) as { timeline: { items: Array<{ id: string }> } };
        expect(payload.timeline.items.map((item) => item.id)).toEqual(expectedIds);
        expect(filtered.stdout).not.toContain(secret);
      }

      // A flag-shaped positional after the terminator cannot turn the default into a filter.
      const unfiltered = await runHub([command, "--json", "--runId", run.id, "--", "--surface", "codex"], env, "", root);
      expect(unfiltered.code, unfiltered.stderr || unfiltered.stdout).toBe(0);
      const payload = parseJson(unfiltered.stdout) as { timeline: { items: Array<{ id: string }> } };
      expect(payload.timeline.items.map((item) => item.id)).toEqual([event.id]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
