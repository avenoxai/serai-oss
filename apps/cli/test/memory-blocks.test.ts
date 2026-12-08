import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  GLOBAL_CLAUDE_MEMORY_BODY,
  SERAI_BLOCK_END,
  SERAI_BLOCK_START,
  SUB_SKILL_COUNT_PLACEHOLDER,
  applyConnectMemoryBlocks,
  hermesLegacySoulPath,
  memoryBodyForTarget,
  migrateHermesSoulFile,
  readMemoryBlockBody,
  removeConnectMemoryBlocks,
  removeSeraiBlock,
  renderMemoryBlockBody,
  routerSubSkillCount,
  surfaceMemoryFiles,
  upsertSeraiBlock
} from "../src/memory-blocks.js";

function makeRoots() {
  const homeDir = mkdtempSync(join(tmpdir(), "serai-mb-home-"));
  const repoRoot = mkdtempSync(join(tmpdir(), "serai-mb-repo-"));
  // Seed the canonical memory-block template — the body now has a single source
  // (no FALLBACK_BODY), so a checkout-shaped repoRoot must carry it.
  const templateDir = join(repoRoot, ".agents", "skills", "serai-agent-bootstrap", "templates");
  mkdirSync(templateDir, { recursive: true });
  writeFileSync(join(templateDir, "memory-block.md"), "Serai connected. Load the router skill.", "utf8");
  return { homeDir, repoRoot };
}

const SAMPLE_BODY = "Serai test block body.";
const CHECKED_IN_REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe("memory-blocks", () => {
  let homeDir: string;
  let repoRoot: string;

  beforeEach(() => {
    ({ homeDir, repoRoot } = makeRoots());
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  describe("upsertSeraiBlock", () => {
    it("creates a fresh file with the sentinel block wrapping the body", () => {
      const path = join(repoRoot, "CLAUDE.md");
      const result = upsertSeraiBlock(path, SAMPLE_BODY, "md");
      expect(result.action).toBe("create");
      const content = readFileSync(path, "utf8");
      expect(content).toContain(SERAI_BLOCK_START);
      expect(content).toContain(SERAI_BLOCK_END);
      expect(content).toContain(SAMPLE_BODY);
    });

    it("is idempotent on re-run with identical body — second pass reports skip-unchanged", () => {
      const path = join(repoRoot, "AGENTS.md");
      upsertSeraiBlock(path, SAMPLE_BODY, "md");
      const second = upsertSeraiBlock(path, SAMPLE_BODY, "md");
      expect(second.action).toBe("skip-unchanged");
    });

    it("updates the block in place without disturbing surrounding prose", () => {
      const path = join(repoRoot, "AGENTS.md");
      writeFileSync(
        path,
        `# User prose\n\nLine one.\n\n${SERAI_BLOCK_START}\nstale\n${SERAI_BLOCK_END}\n\nTrailing note.\n`,
        "utf8"
      );
      const result = upsertSeraiBlock(path, "fresh body", "md");
      expect(result.action).toBe("update");
      const content = readFileSync(path, "utf8");
      expect(content).toContain("# User prose");
      expect(content).toContain("Line one.");
      expect(content).toContain("Trailing note.");
      expect(content).toContain("fresh body");
      expect(content).not.toContain("stale");
      // Sentinels appear exactly once each.
      expect(content.match(new RegExp(SERAI_BLOCK_START.replace(/[!\-]/g, "\\$&"), "g"))?.length).toBe(1);
      expect(content.match(new RegExp(SERAI_BLOCK_END.replace(/[!\-]/g, "\\$&"), "g"))?.length).toBe(1);
    });

    it.each(["\n", "\r\n"])("preserves authored whitespace outside a refreshed block with %j line endings", (newline) => {
      const path = join(repoRoot, "AGENTS.md");
      const before = ["\uFEFF# Project notes", "", "```text", "first", "", "", "second", "```", "", "", ""].join(newline);
      const after = ["", "", "", "## Handwritten guidance", "", "", "Keep this spacing.", ""].join(newline);
      const oldBlock = `${SERAI_BLOCK_START}\nstale\n${SERAI_BLOCK_END}`;
      const freshBlock = `${SERAI_BLOCK_START}\nfresh body\n${SERAI_BLOCK_END}`;
      writeFileSync(path, `${before}${oldBlock}${after}`, "utf8");

      expect(upsertSeraiBlock(path, "fresh body").action).toBe("update");
      expect(readFileSync(path)).toEqual(Buffer.from(`${before}${freshBlock}${after}`));
      expect(upsertSeraiBlock(path, "fresh body").action).toBe("skip-unchanged");
    });

    it("leaves an unchanged block and surrounding authored blank lines byte-identical", () => {
      const path = join(repoRoot, "AGENTS.md");
      const original = `# Notes\n\n\nKeep these lines.\n\n${SERAI_BLOCK_START}\n${SAMPLE_BODY}\n${SERAI_BLOCK_END}\n\n\nTrailing note.\n`;
      writeFileSync(path, original, "utf8");

      expect(upsertSeraiBlock(path, SAMPLE_BODY).action).toBe("skip-unchanged");
      expect(readFileSync(path)).toEqual(Buffer.from(original));
    });

    it("deduplicates owned blocks without rewriting whitespace between or outside them", () => {
      const path = join(repoRoot, "AGENTS.md");
      const before = "# Notes\n\n\n";
      const middle = "\n\n\n```text\none\n\n\n\ntwo\n```\n\n";
      const after = "\n\n\nTrailing note.\n";
      const block = (body: string) => `${SERAI_BLOCK_START}\n${body}\n${SERAI_BLOCK_END}`;
      writeFileSync(path, `${before}${block("old one")}${middle}${block("old two")}${after}`, "utf8");

      expect(upsertSeraiBlock(path, "fresh body").action).toBe("update");
      expect(readFileSync(path)).toEqual(Buffer.from(`${before}${block("fresh body")}${middle}${after}`));
      expect(upsertSeraiBlock(path, "fresh body").action).toBe("skip-unchanged");
    });

    it("collapses duplicate sentinel blocks into one refreshed block", () => {
      const path = join(repoRoot, "AGENTS.md");
      writeFileSync(
        path,
        [
          "# User prose",
          "",
          SERAI_BLOCK_START,
          "stale one",
          SERAI_BLOCK_END,
          "",
          "Middle note.",
          "",
          SERAI_BLOCK_START,
          "stale two",
          SERAI_BLOCK_END,
          "",
          "Trailing note."
        ].join("\n"),
        "utf8"
      );
      const result = upsertSeraiBlock(path, "fresh body", "md");
      expect(result.action).toBe("update");
      const content = readFileSync(path, "utf8");
      expect(content).toContain("# User prose");
      expect(content).toContain("Middle note.");
      expect(content).toContain("Trailing note.");
      expect(content).toContain("fresh body");
      expect(content).not.toContain("stale one");
      expect(content).not.toContain("stale two");
      expect(content.match(new RegExp(SERAI_BLOCK_START.replace(/[!\-]/g, "\\$&"), "g"))?.length).toBe(1);
      expect(content.match(new RegExp(SERAI_BLOCK_END.replace(/[!\-]/g, "\\$&"), "g"))?.length).toBe(1);
    });

    it("appends a fresh block to a file that has prose but no sentinels", () => {
      const path = join(repoRoot, "AGENTS.md");
      writeFileSync(path, "# Project notes\n\nSome content.\n", "utf8");
      const result = upsertSeraiBlock(path, SAMPLE_BODY, "md");
      expect(result.action).toBe("update");
      const content = readFileSync(path, "utf8");
      expect(content).toContain("# Project notes");
      expect(content).toContain("Some content.");
      expect(content).toContain(SERAI_BLOCK_START);
    });

    it("emits Cursor MDC frontmatter when format is 'mdc' and the file is new", () => {
      const path = join(repoRoot, ".cursor", "rules", "serai.mdc");
      const result = upsertSeraiBlock(path, SAMPLE_BODY, "mdc");
      expect(result.action).toBe("create");
      const content = readFileSync(path, "utf8");
      expect(content.startsWith("---")).toBe(true);
      expect(content).toMatch(/description: Serai onboarding context/);
      expect(content).toMatch(/globs: \*\*\/\*/);
      expect(content).toContain(SERAI_BLOCK_START);
    });
  });

  describe("removeSeraiBlock", () => {
    it.each(["\n", "\r\n"])("preserves every byte outside removed blocks with %j line endings", (newline) => {
      const path = join(repoRoot, "AGENTS.md");
      const before = ["\uFEFF# Notes", "", "```text", "one", "", "", "two", "```", "", ""].join(newline);
      const between = ["", "", "", "Handwritten note.", "", ""].join(newline);
      const after = ["", "", "", "Trailing note.", ""].join(newline);
      const block = `${SERAI_BLOCK_START}${newline}body${newline}${SERAI_BLOCK_END}`;
      writeFileSync(path, `${before}${block}${between}${block}${after}`, "utf8");

      expect(removeSeraiBlock(path).action).toBe("removed");
      expect(readFileSync(path)).toEqual(Buffer.from(`${before}${between.slice(newline.length)}${after.slice(newline.length)}`));
      expect(removeSeraiBlock(path).action).toBe("absent");
    });

    it("returns 'absent' when the file does not exist", () => {
      const result = removeSeraiBlock(join(repoRoot, "missing.md"));
      expect(result.action).toBe("absent");
    });

    it("returns 'absent' when the file exists but has no sentinel block", () => {
      const path = join(repoRoot, "AGENTS.md");
      writeFileSync(path, "Just user prose.\n", "utf8");
      expect(removeSeraiBlock(path).action).toBe("absent");
      // File untouched.
      expect(readFileSync(path, "utf8")).toBe("Just user prose.\n");
    });

    it("strips the sentinel block but preserves surrounding prose", () => {
      const path = join(repoRoot, "AGENTS.md");
      writeFileSync(
        path,
        `# Notes\n\n${SERAI_BLOCK_START}\nbody\n${SERAI_BLOCK_END}\n\nKeep me.\n`,
        "utf8"
      );
      const result = removeSeraiBlock(path);
      expect(result.action).toBe("removed");
      const content = readFileSync(path, "utf8");
      expect(content).toContain("# Notes");
      expect(content).toContain("Keep me.");
      expect(content).not.toContain(SERAI_BLOCK_START);
      expect(content).not.toContain(SERAI_BLOCK_END);
    });

    it("removes every duplicate sentinel block while preserving user prose", () => {
      const path = join(repoRoot, "AGENTS.md");
      writeFileSync(
        path,
        [
          "Before.",
          "",
          SERAI_BLOCK_START,
          "body one",
          SERAI_BLOCK_END,
          "",
          "Between.",
          "",
          SERAI_BLOCK_START,
          "body two",
          SERAI_BLOCK_END,
          "",
          "After."
        ].join("\n"),
        "utf8"
      );
      const result = removeSeraiBlock(path);
      expect(result.action).toBe("removed");
      const content = readFileSync(path, "utf8");
      expect(content).toContain("Before.");
      expect(content).toContain("Between.");
      expect(content).toContain("After.");
      expect(content).not.toContain(SERAI_BLOCK_START);
      expect(content).not.toContain(SERAI_BLOCK_END);
    });

    it("deletes a block-only file when the connect path created it", () => {
      const path = join(repoRoot, "AGENTS.md");
      upsertSeraiBlock(path, "body", "md");
      const result = removeSeraiBlock(path);
      expect(result.action).toBe("removed");
      expect(existsSync(path)).toBe(false);
    });

    it("preserves user notes between horizontal rules in a Serai-created Markdown file", () => {
      const path = join(repoRoot, "AGENTS.md");
      upsertSeraiBlock(path, "body", "md");
      const notes = "---\nKeep these project instructions.\n---\n";
      writeFileSync(path, `${readFileSync(path, "utf8")}\n${notes}`, "utf8");

      expect(removeSeraiBlock(path).action).toBe("removed");
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).toContain(notes);
      expect(existsSync(`${path}.serai-created`)).toBe(false);
    });

    it("preserves user-edited frontmatter in a Serai-created Cursor rule", () => {
      const path = join(repoRoot, ".cursor", "rules", "serai.mdc");
      upsertSeraiBlock(path, "body", "mdc");
      const edited = readFileSync(path, "utf8").replace("globs: **/*", "globs: src/**");
      writeFileSync(path, edited, "utf8");

      expect(removeSeraiBlock(path).action).toBe("removed");
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).toContain("globs: src/**");
      expect(readFileSync(path, "utf8")).not.toContain(SERAI_BLOCK_START);
    });

    it.each([
      "---\ncustom: keep me\n---\n",
      "---\nmalformed frontmatter without a closing delimiter\n",
      "----\nKeep these Markdown notes.\n----\n"
    ])("preserves unfamiliar user content in a created file: %s", (notes) => {
      const path = join(repoRoot, "AGENTS.md");
      upsertSeraiBlock(path, "body", "md");
      const block = readFileSync(path, "utf8");
      writeFileSync(path, `${notes}\n${block}`, "utf8");

      expect(removeSeraiBlock(path).action).toBe("removed");
      expect(readFileSync(path, "utf8")).toBe(`${notes}\n`);
    });

    it.each([
      ["LF", "prose\n"],
      ["CRLF", "prose\r\n"],
      ["no trailing newline", "prose"],
      ["trailing blank line", "prose\n\n"]
    ])("does not grow padding across repeated connect/disconnect cycles: %s", (_label, original) => {
      const path = join(repoRoot, "AGENTS.md");
      writeFileSync(path, original, "utf8");
      const results: string[] = [];

      for (let cycle = 0; cycle < 3; cycle += 1) {
        upsertSeraiBlock(path, "body", "md");
        removeSeraiBlock(path);
        results.push(readFileSync(path, "utf8"));
      }

      expect(results[1]).toBe(results[0]);
      expect(results[2]).toBe(results[0]);
    });

    it("does not treat Cursor-style content as disposable in a created Markdown file", () => {
      const cursor = join(repoRoot, "cursor.mdc");
      upsertSeraiBlock(cursor, "body", "mdc");
      const path = join(repoRoot, "AGENTS.md");
      upsertSeraiBlock(path, "body", "md");
      writeFileSync(path, readFileSync(cursor, "utf8"), "utf8");

      expect(removeSeraiBlock(path).action).toBe("removed");
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).toContain("globs: **/*");
    });

    it("retains a pre-existing user file containing the generated Cursor header", () => {
      const managed = join(repoRoot, "managed.mdc");
      upsertSeraiBlock(managed, "body", "mdc");
      const path = join(repoRoot, "user.mdc");
      const original = readFileSync(managed, "utf8");
      writeFileSync(path, original, "utf8");

      expect(removeSeraiBlock(path).action).toBe("removed");
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).toContain("globs: **/*");
    });

    it("deletes a Serai-created Cursor rule with only unchanged generated frontmatter", () => {
      const path = join(repoRoot, ".cursor", "rules", "serai.mdc");
      upsertSeraiBlock(path, "body", "mdc");

      expect(removeSeraiBlock(path).action).toBe("removed");
      expect(existsSync(path)).toBe(false);
      expect(existsSync(`${path}.serai-created`)).toBe(false);
    });

    it("does not delete a user-created block-only file without the Serai sidecar marker", () => {
      const path = join(repoRoot, "AGENTS.md");
      writeFileSync(path, `${SERAI_BLOCK_START}\nbody\n${SERAI_BLOCK_END}\n`, "utf8");
      const result = removeSeraiBlock(path);
      expect(result.action).toBe("removed");
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).not.toContain(SERAI_BLOCK_START);
    });

    it("refuses to plant or remove sentinel blocks through symlinked memory files", () => {
      const target = join(homeDir, "vault-AGENTS.md");
      const link = join(repoRoot, "AGENTS.md");
      writeFileSync(target, "Vault-owned notes.\n", "utf8");
      symlinkSync(target, link);

      expect(upsertSeraiBlock(link, SAMPLE_BODY, "md").action).toBe("skip-symlink");
      expect(readFileSync(target, "utf8")).toBe("Vault-owned notes.\n");

      writeFileSync(target, `${SERAI_BLOCK_START}\nbody\n${SERAI_BLOCK_END}\n`, "utf8");
      expect(removeSeraiBlock(link).action).toBe("skip-symlink");
      expect(readFileSync(target, "utf8")).toContain(SERAI_BLOCK_START);
    });

    it("refuses to plant sentinel blocks through dangling symlinked memory files", () => {
      const target = join(homeDir, "missing-vault-AGENTS.md");
      const link = join(repoRoot, "AGENTS.md");
      symlinkSync(target, link);

      expect(upsertSeraiBlock(link, SAMPLE_BODY, "md").action).toBe("skip-symlink");
      expect(existsSync(target)).toBe(false);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    });
  });

  describe("surfaceMemoryFiles", () => {
    it.each([
      ["claude-code", ["CLAUDE.md"]],
      ["codex", ["AGENTS.md"]],
      ["cursor", [".cursor"]]
    ])("returns the documented memory targets for %s", (surface, hints) => {
      const targets = surfaceMemoryFiles(homeDir, repoRoot, surface);
      expect(targets.length).toBeGreaterThan(0);
      for (const hint of hints) {
        expect(targets.some((target) => target.path.includes(hint))).toBe(true);
      }
    });

    it("returns an empty array for the mcp surface", () => {
      expect(surfaceMemoryFiles(homeDir, repoRoot, "mcp")).toEqual([]);
    });

    it("uses .mdc format for cursor", () => {
      const targets = surfaceMemoryFiles(homeDir, repoRoot, "cursor");
      expect(targets[0]?.format).toBe("mdc");
    });
  });

  describe("Hermes soul note name and Soul.md migration (issue #250)", () => {
    let hermesHome: string;
    // Two distinct entries named Soul.md and SOUL.md can only exist on a case-sensitive
    // filesystem (Linux, Docker). On macOS's default the names are one file, so those cases
    // run in CI and the single-entry cases run everywhere.
    let caseSensitive: boolean;
    const USER_SOUL = "# My persona\n\nI am the operator's Hermes.\n";
    const entries = () => readdirSync(hermesHome).sort();

    beforeEach(() => {
      hermesHome = join(homeDir, ".hermes");
      mkdirSync(hermesHome, { recursive: true });
      writeFileSync(join(hermesHome, "case-probe"), "", "utf8");
      caseSensitive = !existsSync(join(hermesHome, "CASE-PROBE"));
      rmSync(join(hermesHome, "case-probe"));
    });

    it("targets SOUL.md, the name Hermes loads", () => {
      expect(surfaceMemoryFiles(homeDir, repoRoot, "hermes").map((target) => [target.label, target.path])).toEqual([
        ["hermes:project", join(repoRoot, "agent.md")],
        ["hermes:soul", join(hermesHome, "SOUL.md")]
      ]);
    });

    it("a fresh connect creates SOUL.md and its ownership marker, never Soul.md", () => {
      applyConnectMemoryBlocks(homeDir, repoRoot, ["hermes"], repoRoot, { includeProjectTargets: false });
      expect(entries()).toEqual(["SOUL.md", "SOUL.md.serai-created"]);
    });

    it("reports nothing to migrate for an empty or missing Hermes home", () => {
      expect(migrateHermesSoulFile(hermesHome).action).toBe("none");
      expect(migrateHermesSoulFile(join(homeDir, "no-such-home")).action).toBe("none");
      expect(hermesLegacySoulPath(join(homeDir, "no-such-home"))).toBeUndefined();
    });

    it("renames a Serai-created Soul.md to SOUL.md and carries the marker (also the case-only fix)", () => {
      // The exact on-disk state an install made before the fix: Soul.md + its marker.
      upsertSeraiBlock(join(hermesHome, "Soul.md"), GLOBAL_CLAUDE_MEMORY_BODY, "md");
      expect(entries()).toEqual(["Soul.md", "Soul.md.serai-created"]);
      const before = readFileSync(join(hermesHome, "Soul.md"), "utf8");

      const applied = applyConnectMemoryBlocks(homeDir, repoRoot, ["hermes"], repoRoot, { includeProjectTargets: false });

      expect(entries()).toEqual(["SOUL.md", "SOUL.md.serai-created"]);
      expect(readFileSync(join(hermesHome, "SOUL.md"), "utf8")).toBe(before);
      expect(applied).toEqual([{ surface: "hermes", label: "hermes:soul", path: join(hermesHome, "SOUL.md"), action: "skip-unchanged" }]);
      // Still owned after the move: disconnect removes the file Serai created.
      removeConnectMemoryBlocks(homeDir, repoRoot, ["hermes"]);
      expect(entries()).toEqual([]);
    });

    it("renames a user-authored Soul.md without touching its text and without claiming ownership", () => {
      writeFileSync(join(hermesHome, "Soul.md"), USER_SOUL, "utf8");

      expect(migrateHermesSoulFile(hermesHome)).toEqual({
        action: "renamed",
        path: join(hermesHome, "SOUL.md"),
        legacyPath: join(hermesHome, "Soul.md")
      });
      expect(entries()).toEqual(["SOUL.md"]);
      expect(readFileSync(join(hermesHome, "SOUL.md"), "utf8")).toBe(USER_SOUL);

      applyConnectMemoryBlocks(homeDir, repoRoot, ["hermes"], repoRoot, { includeProjectTargets: false });
      expect(readFileSync(join(hermesHome, "SOUL.md"), "utf8").startsWith(USER_SOUL)).toBe(true);
      removeConnectMemoryBlocks(homeDir, repoRoot, ["hermes"]);
      // No marker was ever written, so the user's file survives disconnect.
      expect(entries()).toEqual(["SOUL.md"]);
      expect(readFileSync(join(hermesHome, "SOUL.md"), "utf8").trim()).toBe(USER_SOUL.trim());
    });

    it("is idempotent: a second pass over a migrated home changes nothing", () => {
      upsertSeraiBlock(join(hermesHome, "Soul.md"), GLOBAL_CLAUDE_MEMORY_BODY, "md");
      expect(migrateHermesSoulFile(hermesHome).action).toBe("renamed");
      expect(migrateHermesSoulFile(hermesHome).action).toBe("none");
      expect(entries()).toEqual(["SOUL.md", "SOUL.md.serai-created"]);
    });

    it("never renames or follows a symlinked Soul.md", () => {
      const outside = join(homeDir, "elsewhere.md");
      writeFileSync(outside, USER_SOUL, "utf8");
      symlinkSync(outside, join(hermesHome, "Soul.md"));

      expect(migrateHermesSoulFile(hermesHome).action).toBe("skip-symlink");
      expect(entries()).toEqual(["Soul.md"]);
      expect(lstatSync(join(hermesHome, "Soul.md")).isSymbolicLink()).toBe(true);
      expect(readFileSync(outside, "utf8")).toBe(USER_SOUL);
    });

    it("on a case-insensitive filesystem the two names are one file: only the casing is fixed", (context) => {
      if (caseSensitive) return context.skip();
      writeFileSync(join(hermesHome, "Soul.md"), USER_SOUL, "utf8");
      // Both names "exist" here, yet there is one directory entry — never treated as two files.
      expect(existsSync(join(hermesHome, "SOUL.md"))).toBe(true);
      expect(hermesLegacySoulPath(hermesHome)).toBeUndefined();

      expect(migrateHermesSoulFile(hermesHome).action).toBe("renamed");
      expect(entries()).toEqual(["SOUL.md"]);
      expect(readFileSync(join(hermesHome, "SOUL.md"), "utf8")).toBe(USER_SOUL);
    });

    it("keeps SOUL.md and leaves a differing Soul.md untouched when both exist", (context) => {
      if (!caseSensitive) return context.skip();
      // The reporter's table, row 1: the user's SOUL.md beside the block connect wrote to Soul.md.
      writeFileSync(join(hermesHome, "SOUL.md"), USER_SOUL, "utf8");
      upsertSeraiBlock(join(hermesHome, "Soul.md"), GLOBAL_CLAUDE_MEMORY_BODY, "md");
      const legacyBefore = readFileSync(join(hermesHome, "Soul.md"), "utf8");

      applyConnectMemoryBlocks(homeDir, repoRoot, ["hermes"], repoRoot, { includeProjectTargets: false });

      expect(entries()).toEqual(["SOUL.md", "Soul.md", "Soul.md.serai-created"]);
      expect(readFileSync(join(hermesHome, "Soul.md"), "utf8")).toBe(legacyBefore);
      const soul = readFileSync(join(hermesHome, "SOUL.md"), "utf8");
      expect(soul.startsWith(USER_SOUL)).toBe(true);
      expect(soul).toContain(SERAI_BLOCK_START);
      expect(hermesLegacySoulPath(hermesHome)).toBe(join(hermesHome, "Soul.md"));
    });

    it("disconnect removes what connect wrote under both names and keeps the user's text", (context) => {
      if (!caseSensitive) return context.skip();
      writeFileSync(join(hermesHome, "SOUL.md"), USER_SOUL, "utf8");
      upsertSeraiBlock(join(hermesHome, "Soul.md"), GLOBAL_CLAUDE_MEMORY_BODY, "md");
      applyConnectMemoryBlocks(homeDir, repoRoot, ["hermes"], repoRoot, { includeProjectTargets: false });

      const removed = removeConnectMemoryBlocks(homeDir, repoRoot, ["hermes"], { includeProjectTargets: false });

      expect(removed.map((entry) => [entry.label, entry.action])).toEqual([["hermes:soul", "removed"], ["hermes:soul-legacy", "removed"]]);
      expect(entries()).toEqual(["SOUL.md"]);
      expect(readFileSync(join(hermesHome, "SOUL.md"), "utf8").trim()).toBe(USER_SOUL.trim());
    });

    it("drops a byte-identical legacy duplicate and its marker", (context) => {
      if (!caseSensitive) return context.skip();
      upsertSeraiBlock(join(hermesHome, "Soul.md"), GLOBAL_CLAUDE_MEMORY_BODY, "md");
      writeFileSync(join(hermesHome, "SOUL.md"), readFileSync(join(hermesHome, "Soul.md")));

      expect(migrateHermesSoulFile(hermesHome).action).toBe("removed-duplicate");
      expect(entries()).toEqual(["SOUL.md"]);
    });
  });

  describe("applyConnectMemoryBlocks + removeConnectMemoryBlocks", () => {
    it("plants then strips sentinel blocks for every requested surface", () => {
      const surfaces = ["claude-code", "codex"];
      const applied = applyConnectMemoryBlocks(homeDir, repoRoot, surfaces);
      expect(applied.length).toBeGreaterThan(0);
      expect(applied.every((entry) => entry.action === "create" || entry.action === "update")).toBe(true);

      // CLAUDE.md and AGENTS.md must both exist with the sentinel block.
      expect(readFileSync(join(repoRoot, "CLAUDE.md"), "utf8")).toContain(SERAI_BLOCK_START);
      expect(readFileSync(join(repoRoot, "AGENTS.md"), "utf8")).toContain(SERAI_BLOCK_START);

      const removed = removeConnectMemoryBlocks(homeDir, repoRoot, surfaces);
      expect(removed.every((entry) => entry.action === "removed" || entry.action === "absent")).toBe(true);
      expect(existsSync(join(repoRoot, "CLAUDE.md"))).toBe(false);
      expect(existsSync(join(repoRoot, "AGENTS.md"))).toBe(false);
    });

    it("plants the conditional (non-connected) note into the global ~/.claude/CLAUDE.md", () => {
      // The global file's hooks fire in EVERY repo, so it must NOT claim the project is
      // connected — it carries a conditional note instead (unbound-repo-ux-v1).
      mkdirSync(join(homeDir, ".claude"), { recursive: true });
      applyConnectMemoryBlocks(homeDir, repoRoot, ["claude-code"]);

      const projectBlock = readFileSync(join(repoRoot, "CLAUDE.md"), "utf8");
      const globalBlock = readFileSync(join(homeDir, ".claude", "CLAUDE.md"), "utf8");

      // Project block asserts the connected router body...
      expect(projectBlock).toContain("Serai connected. Load the router skill.");
      // ...while the global block carries the conditional note and NOT the connected body.
      expect(globalBlock).toContain(GLOBAL_CLAUDE_MEMORY_BODY.split("\n")[0]);
      expect(globalBlock).toContain("active only in a repo that contains `.serai/config.json`");
      expect(globalBlock).not.toContain("Serai connected. Load the router skill.");
      expect(globalBlock).toContain(SERAI_BLOCK_START);
    });

    it("keeps global Hermes Soul project-neutral while planting connected prose in the repo", () => {
      mkdirSync(join(homeDir, ".hermes"), { recursive: true });
      applyConnectMemoryBlocks(homeDir, repoRoot, ["hermes"]);

      const projectBlock = readFileSync(join(repoRoot, "agent.md"), "utf8");
      const soulBlock = readFileSync(join(homeDir, ".hermes", "SOUL.md"), "utf8");

      expect(projectBlock).toContain("Serai connected. Load the router skill.");
      expect(soulBlock).toContain("active only in a repo that contains `.serai/config.json`");
      expect(soulBlock).not.toContain("Serai connected. Load the router skill.");
      expect(soulBlock).not.toMatch(/workspaceId|projectId|workspace_[A-Z]+|project_[A-Z]+/);
    });

    it("can repair only machine-global notes without creating project memory", () => {
      mkdirSync(join(homeDir, ".hermes"), { recursive: true });
      const applied = applyConnectMemoryBlocks(
        homeDir,
        repoRoot,
        ["hermes"],
        repoRoot,
        { includeProjectTargets: false }
      );

      expect(applied.map((entry) => entry.label)).toEqual(["hermes:soul"]);
      // The directory listing, not existsSync: on a case-insensitive filesystem every casing
      // "exists", and Hermes on Linux loads exactly `SOUL.md` (issue #250).
      expect(readdirSync(join(homeDir, ".hermes")).sort()).toEqual(["SOUL.md", "SOUL.md.serai-created"]);
      expect(existsSync(join(repoRoot, "agent.md"))).toBe(false);
    });

    it("apply is idempotent — re-running on a freshly applied tree reports skip-unchanged", () => {
      const surfaces = ["codex"];
      applyConnectMemoryBlocks(homeDir, repoRoot, surfaces);
      const second = applyConnectMemoryBlocks(homeDir, repoRoot, surfaces);
      expect(second.every((entry) => entry.action === "skip-unchanged")).toBe(true);
    });

    it("can read the router-owned template from a separate source root", () => {
      const templateRoot = mkdtempSync(join(tmpdir(), "serai-mb-template-"));
      try {
        const templateDir = join(templateRoot, ".agents", "skills", "serai-agent-bootstrap", "templates");
        mkdirSync(templateDir, { recursive: true });
        writeFileSync(join(templateDir, "memory-block.md"), "Custom router template.", "utf8");

        applyConnectMemoryBlocks(homeDir, repoRoot, ["codex"], templateRoot);

        const content = readFileSync(join(repoRoot, "AGENTS.md"), "utf8");
        expect(content).toContain("Custom router template.");
      } finally {
        rmSync(templateRoot, { recursive: true, force: true });
      }
    });

    it("fails closed when the canonical template is missing (no silent fallback)", () => {
      const bare = mkdtempSync(join(tmpdir(), "serai-mb-bare-"));
      try {
        expect(() => readMemoryBlockBody(bare)).toThrow(/template not found/);
      } finally {
        rmSync(bare, { recursive: true, force: true });
      }
    });

    it("keeps demo fixture ids out of the real-scope memory block", () => {
      const body = readMemoryBlockBody(CHECKED_IN_REPO_ROOT);

      expect(body).toContain("SERAI_RUNTIME_MODE=demo");
      expect(body).not.toMatch(/\bws_demo\b/);
      expect(body).not.toMatch(/\bproj_serai\b/);
    });

    // W-41-11 (Pro issue 41 §1.2 / §3 / §6.2). This assertion used to pin the DEFECT: it required
    // the planted block to teach `hub session-start --workspace "$WORKSPACE_ID" --project
    // "$PROJECT_ID"` behind a two-line `node -p` preamble. On a bound repository the CLI resolves
    // workspace and project from `.serai/config.json` itself, and passing them adds a mismatch
    // warning and nothing else — so the block `hub connect` plants in a stranger's repo was
    // teaching the prohibited form. It now pins the contract instead.
    it("teaches the scope-free session-start form, with no shell preamble", () => {
      const body = readMemoryBlockBody(CHECKED_IN_REPO_ROOT);

      expect(body).toContain("hub session-start --surface <surface> --json");
      expect(body).toContain("no scope flags");
      expect(body).not.toMatch(/WORKSPACE_ID=/);
      expect(body).not.toMatch(/PROJECT_ID=/);
      expect(body).not.toContain("require('./.serai/config.json').workspace");
      for (const line of body.split("\n").filter((candidate) => candidate.includes("session-start"))) {
        expect(line, `session-start line still carries a scope flag: ${line}`).not.toMatch(/--workspace\b/);
        expect(line, `session-start line still carries a scope flag: ${line}`).not.toMatch(/--project\b/);
      }
    });

    it("names the per-surface token file and marks the single-file form legacy", () => {
      // The block named `~/.serai/agent.json` flatly, but `agentConfigFileName(surface)` writes
      // `agent.<surface>.json` and only READS the bare file as a back-compat fallback
      // (apps/cli/src/agent-config.ts). A reader following the old wording looked for a file a
      // fresh install never creates.
      const body = readMemoryBlockBody(CHECKED_IN_REPO_ROOT);

      expect(body).toContain("~/.serai/agent.<surface>.json");
      expect(body).toMatch(/legacy[^.]*`agent\.json`/);
      expect(body).toContain("never committed");
    });

    it("points at the installed launcher, never at Serai's own checkout", () => {
      const body = readMemoryBlockBody(CHECKED_IN_REPO_ROOT);
      expect(body).toContain("~/.local/bin/hub");
      expect(body).not.toContain("cd apps/cli");
      expect(body).not.toContain("corepack pnpm exec tsx");
      // Reject instructions that change cwd; the wording explaining scope may evolve.
      expect(body).not.toMatch(/(?:^|[;\n`])\s*cd\s+\S+/);
    });

    it("plants installed-skill discovery in a foreign project for every filesystem client", () => {
      applyConnectMemoryBlocks(homeDir, repoRoot, ["codex", "claude-code", "hermes"], CHECKED_IN_REPO_ROOT);
      for (const name of ["AGENTS.md", "CLAUDE.md", "agent.md"]) {
        const body = readFileSync(join(repoRoot, name), "utf8");
        expect(body).toContain("`serai-agent-bootstrap`");
        for (const location of ["~/.claude/skills/", "~/.agents/skills/", "~/.hermes/skills/", "~/.flowly/skills/"]) {
          expect(body).toContain(location);
        }
        expect(body).not.toContain(".agents/skills/serai-agent-bootstrap/SKILL.md");
        expect(body).toContain("~/.local/bin/hub");
        expect(body).toContain("no_skill_reason");
      }
    });

    it("remove is idempotent — re-running on a stripped tree reports absent", () => {
      const surfaces = ["codex"];
      applyConnectMemoryBlocks(homeDir, repoRoot, surfaces);
      removeConnectMemoryBlocks(homeDir, repoRoot, surfaces);
      const second = removeConnectMemoryBlocks(homeDir, repoRoot, surfaces);
      expect(second.every((entry) => entry.action === "absent")).toBe(true);
    });
  });
});

/**
 * W-41-11 (GPT Pro issue 41 §1.2 / §3 CLAUDE-AGENTS row / §6.2). One doctrine source, three
 * projections: the connected-repo block (planted into CLAUDE.md / AGENTS.md / agent.md /
 * .cursor/rules/serai.mdc), the machine-global conditional note, and the web bundled module. The
 * failure the finding names is that the projections had drifted apart by hand — the planted block
 * taught the prohibited scope-flag `session-start` form, named a token path a fresh install never
 * writes, and stated a roster size ("16") the router table had already outgrown ("17").
 */
describe("doctrine projections", () => {
  const ROUTER_SKILL_REL = ".agents/skills/serai-agent-bootstrap/SKILL.md";
  const TEMPLATE_REL = ".agents/skills/serai-agent-bootstrap/templates/memory-block.md";

  /** Every tracked file that states the roster size in prose. */
  const ROSTER_DOCS = [
    ROUTER_SKILL_REL,
    ".agents/skills/serai-agent-bootstrap/references/router-background.md",
    ".agents/skills/serai-agent-bootstrap/references/connect-and-wire.md",
    "CLAUDE.md",
    "AGENTS.md"
  ] as const;

  const SENTINEL_BLOCK_RE = new RegExp(`${SERAI_BLOCK_START}[\\s\\S]*?${SERAI_BLOCK_END}`);

  function sentinelBlockOf(relativePath: string): string {
    const text = readFileSync(join(CHECKED_IN_REPO_ROOT, relativePath), "utf8");
    const match = text.match(SENTINEL_BLOCK_RE);
    if (!match) throw new Error(`${relativePath} carries no Serai sentinel block`);
    return match[0];
  }

  /** The block `upsertSeraiBlock` would write for a project target, from the canonical template. */
  function generatedConnectedBlock(): string {
    const body = readMemoryBlockBody(CHECKED_IN_REPO_ROOT).trim();
    return `${SERAI_BLOCK_START}\n${body}\n${SERAI_BLOCK_END}`;
  }

  function statedRosterNumbers(text: string): number[] {
    return [...text.matchAll(/\b(\d+)\s+(?:domain\s+)?sub-skill/g)].map((match) => Number(match[1]));
  }

  describe("routerSubSkillCount", () => {
    it("counts one row per sub-skill in the router table", () => {
      const skill = readFileSync(join(CHECKED_IN_REPO_ROOT, ROUTER_SKILL_REL), "utf8");
      const rows = skill.split("\n").filter((line) => /^\| \[`serai-[a-z0-9-]+`\]\(/.test(line));

      expect(rows.length).toBeGreaterThan(10);
      expect(routerSubSkillCount(CHECKED_IN_REPO_ROOT)).toBe(rows.length);
    });

    it("excludes the mandatory closeout skill, which is not an on-demand row", () => {
      const skill = readFileSync(join(CHECKED_IN_REPO_ROOT, ROUTER_SKILL_REL), "utf8");

      expect(skill).toContain("`serai-skill-forge` is **not on-demand**");
      expect(skill.split("\n").some((line) => /^\| \[`serai-skill-forge`\]\(/.test(line))).toBe(false);
    });

    it("fails closed when the router skill is missing", () => {
      const bare = mkdtempSync(join(tmpdir(), "serai-router-bare-"));
      try {
        expect(() => routerSubSkillCount(bare)).toThrow(/router skill not found/);
      } finally {
        rmSync(bare, { recursive: true, force: true });
      }
    });

    it("fails closed when the router table has no rows", () => {
      const empty = mkdtempSync(join(tmpdir(), "serai-router-empty-"));
      try {
        const dir = join(empty, ".agents", "skills", "serai-agent-bootstrap");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "SKILL.md"), "# Router\n\nNo table here.\n", "utf8");
        expect(() => routerSubSkillCount(empty)).toThrow(/no sub-skill table rows/);
      } finally {
        rmSync(empty, { recursive: true, force: true });
      }
    });
  });

  describe("renderMemoryBlockBody", () => {
    it("substitutes the derived roster count", () => {
      const rendered = renderMemoryBlockBody(
        `lists the ${SUB_SKILL_COUNT_PLACEHOLDER} domain sub-skills`,
        CHECKED_IN_REPO_ROOT
      );
      expect(rendered).toBe(`lists the ${routerSubSkillCount(CHECKED_IN_REPO_ROOT)} domain sub-skills`);
    });

    it("leaves a placeholder-free body untouched and needs no router skill", () => {
      const bare = mkdtempSync(join(tmpdir(), "serai-render-bare-"));
      try {
        expect(renderMemoryBlockBody("Serai connected. Load the router skill.", bare))
          .toBe("Serai connected. Load the router skill.");
      } finally {
        rmSync(bare, { recursive: true, force: true });
      }
    });

    it("refuses to plant a body with an unresolved placeholder", () => {
      expect(() => renderMemoryBlockBody("roster {{UNKNOWN_TOKEN}} here", CHECKED_IN_REPO_ROOT))
        .toThrow(/unresolved placeholders: \{\{UNKNOWN_TOKEN\}\}/);
    });
  });

  describe("roster count derivation", () => {
    it("keeps the count out of the template as a literal", () => {
      const template = readFileSync(join(CHECKED_IN_REPO_ROOT, TEMPLATE_REL), "utf8");

      expect(template).toContain(SUB_SKILL_COUNT_PLACEHOLDER);
      expect(statedRosterNumbers(template), "the template must derive the roster count, not state it")
        .toEqual([]);
    });

    it.each(ROSTER_DOCS)("%s states only the derived roster count", (relativePath) => {
      const expected = routerSubSkillCount(CHECKED_IN_REPO_ROOT);
      const stated = statedRosterNumbers(readFileSync(join(CHECKED_IN_REPO_ROOT, relativePath), "utf8"));

      expect(stated.length, `${relativePath} states no roster count`).toBeGreaterThan(0);
      for (const value of stated) {
        expect(value, `${relativePath} states a roster size of ${value}, but the router table has ${expected} rows`)
          .toBe(expected);
      }
    });

    it("renders the derived count into the planted body", () => {
      const body = readMemoryBlockBody(CHECKED_IN_REPO_ROOT);
      expect(body).not.toContain(SUB_SKILL_COUNT_PLACEHOLDER);
      expect(statedRosterNumbers(body)).toEqual([routerSubSkillCount(CHECKED_IN_REPO_ROOT)]);
    });
  });

  describe("projection identity", () => {
    it.each(["CLAUDE.md", "AGENTS.md"])(
      "%s carries exactly the generated connected projection",
      (relativePath) => {
        expect(sentinelBlockOf(relativePath)).toBe(generatedConnectedBlock());
      }
    );

    it("keeps the two repo doctrine files byte-identical to each other", () => {
      expect(sentinelBlockOf("AGENTS.md")).toBe(sentinelBlockOf("CLAUDE.md"));
    });

    it("plants that same block through the real write path", () => {
      const home = mkdtempSync(join(tmpdir(), "serai-proj-home-"));
      const project = mkdtempSync(join(tmpdir(), "serai-proj-repo-"));
      try {
        applyConnectMemoryBlocks(home, project, ["codex"], CHECKED_IN_REPO_ROOT);
        const planted = readFileSync(join(project, "AGENTS.md"), "utf8");
        expect(planted).toContain(generatedConnectedBlock());
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(project, { recursive: true, force: true });
      }
    });
  });

  describe("the machine-global note stays a separate projection", () => {
    it.each(["claude-code:global", "hermes:soul"])(
      "%s never receives the connected body",
      (label) => {
        const connected = readMemoryBlockBody(CHECKED_IN_REPO_ROOT);
        const body = memoryBodyForTarget(label, connected);

        expect(body).toBe(GLOBAL_CLAUDE_MEMORY_BODY);
        expect(body).not.toBe(connected);
        expect(body).not.toContain("This project is connected to");
      }
    );

    it.each(["claude-code:project", "codex:project", "hermes:project", "cursor:rule"])(
      "%s receives the connected body verbatim",
      (label) => {
        const connected = readMemoryBlockBody(CHECKED_IN_REPO_ROOT);
        expect(memoryBodyForTarget(label, connected)).toBe(connected);
      }
    );

    it("states no roster count of its own, so it cannot drift from the router table", () => {
      // Pro §1.2 / ledger #15: the global note must stay distinct from the connected body, and it
      // deliberately carries no roster size — there is nothing here to keep in sync.
      expect(statedRosterNumbers(GLOBAL_CLAUDE_MEMORY_BODY)).toEqual([]);
      expect(GLOBAL_CLAUDE_MEMORY_BODY).toContain("active only in a repo that contains `.serai/config.json`");
    });
  });
});

// Toolchain metadata is independent of the connected project's bootstrap instructions.
describe("repository toolchain pin", () => {
  it("pins the package manager used to build the installer", () => {
    const pkg = JSON.parse(readFileSync(join(CHECKED_IN_REPO_ROOT, "package.json"), "utf8")) as { packageManager?: string };
    expect(pkg.packageManager).toBe("pnpm@9.15.1");
  });
});
