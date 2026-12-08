import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { connectVaultSource, syncVaultSource } from "../src/vault-sync.js";
import { walkVault } from "../src/vault-walk.js";

let root: string;
const safeFiles = [".hidden.md", "drafts/draft.md", "nested/secret-notes/deep.md", "notes/keep.md", "root.md", "secret-notes/private.md"];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
  root = mkdtempSync(join(tmpdir(), "serai-vault-globs-"));
  for (const path of [...safeFiles, ".git/ignored.md", "node_modules/ignored.md", ".obsidian-cache/ignored.md", "private/ignored.md", "notes/page.txt"]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "# Fixture note\n\nSafe contents.\n");
  }
  writeFileSync(join(root, "credential.md"), ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-"));
  symlinkSync(join(root, "root.md"), join(root, "linked.md"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("walkVault include and exclude globs", () => {
  it.each([
    { options: { includeGlobs: ["notes/**/*.md"] }, expected: ["notes/keep.md"] },
    { options: { excludeGlobs: ["**/secret-notes/**"] }, expected: [".hidden.md", "drafts/draft.md", "notes/keep.md", "root.md"] },
    { options: { includeGlobs: ["**/*.md"], excludeGlobs: ["**/drafts/**", "**/secret-notes/**"] }, expected: [".hidden.md", "notes/keep.md", "root.md"] },
    { options: { includeGlobs: ["root.md", "notes/*.md"], excludeGlobs: ["**/keep.md"] }, expected: ["root.md"] },
    { options: { includeGlobs: [] }, expected: [] }
  ])("enforces $options on relative vault paths", ({ options, expected }) => {
    const walk = walkVault(root, options);
    expect(walk.files.map((file) => file.path)).toEqual(expected);
    expect(Object.keys(walk.manifest)).toEqual(expected);
    for (const path of safeFiles.filter((path) => !expected.includes(path))) {
      expect(walk.skipped).toContainEqual({ path, reason: "excluded-by-glob" });
    }
  });

  it("keeps the fixed directory, markdown, symlink and secret skips as a floor", () => {
    const walk = walkVault(root, { includeGlobs: ["**/*"], excludeGlobs: [] });
    expect(walk.files.map((file) => file.path)).toEqual(safeFiles);
    expect(walk.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "credential.md", reason: "secret" }),
      expect.objectContaining({ path: "linked.md", reason: "symlink" }),
      { path: "notes/page.txt", reason: "attachment" }
    ]));
  });

  it("excludes secret-named Markdown even beneath a directory with a line break", () => {
    const path = "notes\narchive/.env.notes.md";
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "# Private workspace notes\n");
    const walk = walkVault(root, { includeGlobs: ["**/*.md"], excludeGlobs: ["**/drafts/**"] });
    expect(walk.files.some((file) => file.path === path)).toBe(false);
    expect(walk.skipped).toContainEqual({ path, reason: "excluded-by-glob" });
  });

  it.each([".env\\notes.md", "nested/.env\\notes.md"])("excludes a secret filename with a literal backslash: %s", (path) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "# Private workspace notes\n");
    const displayPath = path.replace(/\\/g, "/");
    const walk = walkVault(root, { includeGlobs: ["**/*.md"], excludeGlobs: ["**/drafts/**"] });
    expect(walk.files.some((file) => file.path === displayPath)).toBe(false);
    expect(walk.skipped).toContainEqual({ path: displayPath, reason: "excluded-by-glob" });
  });

  it.each(["notes\\unexpected.md", "notes\\nested/foreign.md"])("uses filesystem segments for includes: %s", (path) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "# Outside the included directory\n");
    const walk = walkVault(root, { includeGlobs: ["notes/**/*.md"] });
    expect(walk.files.map((file) => file.path)).toEqual(["notes/keep.md"]);
    expect(walk.skipped).toContainEqual({ path: path.replace(/\\/g, "/"), reason: "excluded-by-glob" });
  });

  it("retains exclusions matching the legacy display path as a floor", () => {
    const path = "secret-notes\\archived/foreign.md";
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "# Excluded workspace notes\n");
    const displayPath = path.replace(/\\/g, "/");
    const walk = walkVault(root, { excludeGlobs: ["**/secret-notes/**"] });
    expect(walk.files.some((file) => file.path === displayPath)).toBe(false);
    expect(walk.skipped).toContainEqual({ path: displayPath, reason: "excluded-by-glob" });
  });

  it.each([undefined, [], ["**/drafts/**"]])("keeps the secret-excluding defaults with caller excludes %j", (excludeGlobs) => {
    const path = ".env.notes.md";
    writeFileSync(join(root, path), "# Private workspace notes\n");
    const walk = walkVault(root, { excludeGlobs });
    expect(walk.files.some((file) => file.path === path)).toBe(false);
    expect(walk.skipped).toContainEqual({ path, reason: "excluded-by-glob" });
  });

  it("keeps the file set when stored vault defaults mirror the fixed skips", () => {
    writeFileSync(join(root, "UPPER.MD"), "# Uppercase Markdown\n\nSafe contents.\n");
    const store = new InMemoryHubStore(createDemoDataset());
    const { source } = connectVaultSource({
      store, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", repoUrl: root,
      homeDir: join(root, "fixture-home")
    });
    const legacy = walkVault(root);
    const filtered = walkVault(root, { includeGlobs: source.includeGlobs, excludeGlobs: source.excludeGlobs });
    expect(filtered.files.map((file) => file.path)).toEqual(legacy.files.map((file) => file.path));
    expect(filtered.manifest).toEqual(legacy.manifest);
  });
});

describe("syncVaultSource stored globs", () => {
  it("passes persisted include and exclude globs into the vault walk", async () => {
    rmSync(join(root, ".git"), { recursive: true, force: true });
    const store = new InMemoryHubStore(createDemoDataset());
    const scope = { store, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", homeDir: join(root, "fixture-home") };
    const { source } = connectVaultSource({ ...scope, repoUrl: root });
    store.appendContextSource({
      ...source, includeGlobs: ["notes/**/*.md", "secret-notes/**/*.md"], excludeGlobs: ["**/secret-notes/**"]
    });
    const result = await syncVaultSource({ ...scope, contextSourceId: source.id, vaultRoot: root });
    expect(Object.keys(result.walked!.manifest)).toEqual(["notes/keep.md"]);
    expect(result.plan.creates.map((item) => item.path)).toEqual(["notes/keep.md"]);
    expect(result.walked!.skipped).toContainEqual({ path: "secret-notes/private.md", reason: "excluded-by-glob" });
  });
});
