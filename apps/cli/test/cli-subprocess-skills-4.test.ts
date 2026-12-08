import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSkillMarkdown, skillCanonicalBody } from "@serai/core";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("skill-install command (P1.R1)", () => {
    it("plans the write to the discovered .agents/skills/<slug> path without touching disk (dry-run)", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-cli-skill-install-plan-"));
      try {
        const result = await runHub([
          "skill-install", "--json",
          "--slug", "my-skill",
          "--surface", "codex",
          "--homeDir", home,
          "--content", "# My Skill\n\nbody"
        ]);
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          mode: string; surface: string; slug: string; installDir: string;
          steps: { action: string; path: string }[];
        };
        expect(parsed.mode).toBe("plan");
        expect(parsed.slug).toBe("my-skill");
        expect(parsed.installDir).toBe(join(home, ".agents", "skills", "my-skill"));
        expect(parsed.steps[0]?.action).toBe("write");
        expect(parsed.steps[0]?.path).toBe(join(home, ".agents", "skills", "my-skill", "SKILL.md"));
        // Dry-run writes nothing.
        expect(existsSync(join(home, ".agents", "skills", "my-skill", "SKILL.md"))).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("writes the authored SKILL.md under the skills root with --apply, then is idempotent", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-cli-skill-install-apply-"));
      const skillPath = join(home, ".agents", "skills", "my-skill", "SKILL.md");
      try {
        const first = await runHub([
          "skill-install", "--json", "--slug", "my-skill", "--surface", "codex",
          "--homeDir", home, "--apply", "--content", "# My Skill\n\nbody"
        ]);
        expect(first.code).toBe(0);
        const firstParsed = parseJson(first.stdout) as { mode: string; applied: { written: string[]; skipped: string[]; errors: unknown[] } };
        expect(firstParsed.mode).toBe("apply");
        expect(firstParsed.applied.errors).toEqual([]);
        expect(firstParsed.applied.written).toContain(skillPath);
        expect(existsSync(skillPath)).toBe(true);
        expect(parseSkillMarkdown(readFileSync(skillPath, "utf8")).provenance).toMatchObject({ origin: "agent", status: "draft", trust: "allowlisted" });
        expect(skillCanonicalBody(readFileSync(skillPath, "utf8"))).toBe("# My Skill\n\nbody");

        const second = await runHub([
          "skill-install", "--json", "--slug", "my-skill", "--surface", "codex",
          "--homeDir", home, "--apply", "--content", "# My Skill\n\nbody"
        ]);
        const secondParsed = parseJson(second.stdout) as { applied: { written: string[]; skipped: string[] } };
        expect(secondParsed.applied.written).toEqual([]);
        expect(secondParsed.applied.skipped).toContain(skillPath);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("reads the authored SKILL.md from --contentFile without putting the body in argv", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-cli-skill-install-file-"));
      const sourcePath = join(home, "authored-skill.md");
      const skillPath = join(home, ".agents", "skills", "my-skill", "SKILL.md");
      const sentinel = "PLAN_MUST_NOT_DISCLOSE_THIS_AUTHORED_BODY";
      const content = `# My Skill\n\n${sentinel}`;
      try {
        writeFileSync(sourcePath, content, "utf8");
        const plan = await runHub([
          "skill-install", "--json", "--slug", "my-skill", "--surface", "codex",
          "--homeDir", home, "--contentFile", sourcePath
        ]);
        expect(plan.code).toBe(0);
        expect(plan.stdout).not.toContain(sentinel);
        const planned = parseJson(plan.stdout) as {
          steps: Array<Record<string, unknown> & { contentSha256?: string; bytes?: number }>;
        };
        expect(planned.steps[0]).not.toHaveProperty("content");
        expect(planned.steps[0]).toMatchObject({
          contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/)
        });

        const result = await runHub([
          "skill-install", "--json", "--slug", "my-skill", "--surface", "codex",
          "--homeDir", home, "--apply", "--contentFile", sourcePath
        ]);
        expect(result.code).toBe(0);
        expect(skillCanonicalBody(readFileSync(skillPath, "utf8"))).toBe(content);
        expect(planned.steps[0]?.bytes).toBe(Buffer.byteLength(readFileSync(skillPath, "utf8"), "utf8"));
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("refuses to overwrite differing content without --force, and overwrites with it", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-cli-skill-install-force-"));
      const skillPath = join(home, ".agents", "skills", "my-skill", "SKILL.md");
      try {
        await runHub(["skill-install", "--json", "--slug", "my-skill", "--surface", "codex", "--homeDir", home, "--apply", "--content", "# A"]);
        const noForce = await runHub(["skill-install", "--json", "--slug", "my-skill", "--surface", "codex", "--homeDir", home, "--apply", "--content", "# B"]);
        const noForceParsed = parseJson(noForce.stdout) as { applied: { written: string[] } };
        expect(noForceParsed.applied.written).toEqual([]);
        expect(skillCanonicalBody(readFileSync(skillPath, "utf8"))).toBe("# A");

        const forced = await runHub(["skill-install", "--json", "--slug", "my-skill", "--surface", "codex", "--homeDir", home, "--apply", "--force", "--content", "# B"]);
        const forcedParsed = parseJson(forced.stdout) as { applied: { written: string[] } };
        expect(forcedParsed.applied.written).toContain(skillPath);
        expect(skillCanonicalBody(readFileSync(skillPath, "utf8"))).toBe("# B");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("derives the slug from --name when --slug is omitted", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-cli-skill-install-name-"));
      try {
        const result = await runHub(["skill-install", "--json", "--name", "Verified Deploy Runbook!", "--surface", "codex", "--homeDir", home, "--content", "# x"]);
        const parsed = parseJson(result.stdout) as { slug: string; installDir: string };
        expect(parsed.slug).toBe("verified-deploy-runbook");
        expect(parsed.installDir).toBe(join(home, ".agents", "skills", "verified-deploy-runbook"));
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("errors when neither --slug nor --name is provided", async () => {
      const result = await runHub(["skill-install", "--json", "--surface", "codex", "--content", "# x"]);
      const parsed = parseJson(result.stdout) as { error?: { message?: string } };
      expect(parsed.error?.message).toMatch(/requires --slug/);
    });

    it("errors when --content and --contentFile are missing", async () => {
      const result = await runHub(["skill-install", "--json", "--slug", "my-skill", "--surface", "codex"]);
      const parsed = parseJson(result.stdout) as { error?: { message?: string } };
      expect(parsed.error?.message).toMatch(/requires --content or --contentFile/);
    });

    it("rejects the mcp surface which has no on-disk skills root", async () => {
      const result = await runHub(["skill-install", "--json", "--slug", "my-skill", "--surface", "mcp", "--content", "# x"]);
      const parsed = parseJson(result.stdout) as { error?: { message?: string } };
      expect(parsed.error?.message).toMatch(/no on-disk skills root/);
    });
  });
});
