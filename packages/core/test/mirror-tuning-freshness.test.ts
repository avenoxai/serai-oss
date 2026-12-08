import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createEmptyDataset,
  invalidateMirrorSnapshotForTuningChange,
  loadMirrorSnapshot,
  persistMirrorSnapshot
} from "../src/store.js";

const SCOPE = { workspaceId: "11111111-1111-4111-8111-111111111111", projectId: "22222222-2222-4222-8222-222222222222" };
const ACTIVATED_VERSION = "knobs.v3+ws.2";

describe("mirror snapshot tuning freshness", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-mirror-tuning-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe("tuningVersion read seam", () => {
    it("serves a snapshot whose stamped tuning version matches the expected one", () => {
      persistMirrorSnapshot(dir, createEmptyDataset(), SCOPE, { tuningVersion: ACTIVATED_VERSION });
      const snapshot = loadMirrorSnapshot(dir, { tuningVersion: ACTIVATED_VERSION });
      expect(snapshot?.tuningVersion).toBe(ACTIVATED_VERSION);
      expect(snapshot?.scope).toEqual(SCOPE);
    });

    it("rejects a snapshot stamped with a different tuning version than expected", () => {
      persistMirrorSnapshot(dir, createEmptyDataset(), SCOPE, { tuningVersion: ACTIVATED_VERSION });
      expect(loadMirrorSnapshot(dir, { tuningVersion: "knobs.v3+ws.3" })).toBeUndefined();
    });

    it("accepts any self-consistently stamped version on a bare load — why activation must invalidate", () => {
      // The header's contractHash binds the STAMPED version, so a reader that
      // does not know the currently-active version (the warm session-start
      // selector) cannot detect staleness from the file alone. This test pins
      // the gap the activation-side invalidation below exists to close.
      persistMirrorSnapshot(dir, createEmptyDataset(), SCOPE, { tuningVersion: "knobs.v3+ws.1" });
      expect(loadMirrorSnapshot(dir)?.tuningVersion).toBe("knobs.v3+ws.1");
    });
  });

  describe("invalidateMirrorSnapshotForTuningChange", () => {
    it("deletes the snapshot when the activated workspace matches", () => {
      persistMirrorSnapshot(dir, createEmptyDataset(), SCOPE, { tuningVersion: "knobs.v3+ws.1" });
      expect(invalidateMirrorSnapshotForTuningChange(dir, { workspaceId: SCOPE.workspaceId })).toBe(true);
      expect(existsSync(join(dir, "snapshot.json"))).toBe(false);
      expect(loadMirrorSnapshot(dir)).toBeUndefined();
    });

    it("matches on workspace alone: a project-scoped snapshot in the activated workspace is dropped", () => {
      // Tuning overrides are workspace-scoped, so a workspace-wide activation
      // must also invalidate project-scoped snapshots of that workspace.
      persistMirrorSnapshot(dir, createEmptyDataset(), SCOPE, { tuningVersion: "knobs.v3+ws.1" });
      expect(invalidateMirrorSnapshotForTuningChange(dir, { workspaceId: SCOPE.workspaceId })).toBe(true);
    });

    it("leaves a foreign workspace's snapshot intact", () => {
      persistMirrorSnapshot(dir, createEmptyDataset(), SCOPE, { tuningVersion: "knobs.v3+ws.1" });
      expect(invalidateMirrorSnapshotForTuningChange(dir, { workspaceId: "33333333-3333-4333-8333-333333333333" })).toBe(false);
      expect(loadMirrorSnapshot(dir)?.scope).toEqual(SCOPE);
    });

    it("returns false when no snapshot exists", () => {
      expect(invalidateMirrorSnapshotForTuningChange(dir, { workspaceId: SCOPE.workspaceId })).toBe(false);
    });

    it("deletes unconditionally when no scope guard is given", () => {
      persistMirrorSnapshot(dir, createEmptyDataset(), SCOPE, { tuningVersion: "knobs.v3+ws.1" });
      expect(invalidateMirrorSnapshotForTuningChange(dir)).toBe(true);
      expect(existsSync(join(dir, "snapshot.json"))).toBe(false);
    });
  });
});
