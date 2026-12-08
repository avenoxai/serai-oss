import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { exportVaultDocuments } from "../src/vault-export.js";
import { connectVaultSource } from "../src/vault-sync.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

describe("OKF export collision apply guard", () => {
  it.each(["index.md", "log.md"])("preserves the existing %s file, manifest and receipts when switching profiles", (path) => {
    const folder = mkdtempSync(join(tmpdir(), "serai-export-collision-vault-"));
    const homeDir = mkdtempSync(join(tmpdir(), "serai-export-collision-home-"));
    try {
      const store = new InMemoryHubStore(createDemoDataset());
      const connected = connectVaultSource({ ...scope, store, repoUrl: folder, homeDir });
      store.upsertDocument({ ...scope, path, title: "Important note", content: "Unique authored body.\n" });
      const input = { ...scope, store, contextSourceId: connected.source.id, vaultRoot: folder, homeDir, apply: true };
      exportVaultDocuments({ ...input, exportProfile: "obsidian" });
      const original = readFileSync(join(folder, "serai", path), "utf8");
      const before = store.snapshot();
      const metadata = before.contextSources.find((source) => source.id === connected.source.id)!.metadata;

      const preview = exportVaultDocuments({ ...input, apply: false, exportProfile: "okf", full: true });
      expect(preview.plan.aborted).toBe(true);
      expect(() => exportVaultDocuments({ ...input, exportProfile: "okf", full: true })).toThrow(
        new RegExp(`Vault export plan aborted.*reserved-path-collision.*serai/${path.replace(".", "\\.")}`)
      );
      expect(readFileSync(join(folder, "serai", path), "utf8")).toBe(original);
      const after = store.snapshot();
      expect(after.contextSources.find((source) => source.id === connected.source.id)!.metadata).toEqual(metadata);
      expect(after.receipts).toEqual(before.receipts);
    } finally {
      rmSync(folder, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
