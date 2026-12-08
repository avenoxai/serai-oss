// `hub vault status --health` (PR #214): who may be counted, and what may be printed.
//
// The summary counts documents with the gardener's own read decision, so it needs the gardener's
// visibility inputs on a store that hydrates by diet. These cases refresh the Supabase store double
// on the verb's own diet, then check that a note another seat marked private is neither counted
// nor named, that the health block carries counts and fixed reason codes only, and that an actor
// without a seat is refused the same way `hub documents` and the gardener refuse it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  resolveActorAccess,
  hydrationSectionsForCliCommand,
  InMemoryHubStore,
  JsonlHubStore,
  planDocumentGardener,
  type HubStore,
  type SeatRole
} from "@serai/core";
import {
  fillerMarkingRows,
  makeStore,
  NOW,
  privateMarkingRows,
  PROJECT,
  SEAT_A_ACTOR,
  SEAT_B_ACTOR,
  seedWithSeatAPrivateResources,
  WORKSPACE_OWNER_ACTOR,
  WS,
  type FakeDbOptions
} from "../../../packages/core/test/helpers/audience-marking-fixture.js";
import {
  DOCUMENT_CANARY_PATTERN,
  SKIP_CANARY_PATTERN,
  VAULT_SOURCE_ALIAS,
  VAULT_SOURCE_ID,
  vaultHealthRows
} from "../../../packages/core/test/helpers/vault-health-fixture.js";
import { printHuman } from "../src/dispatch/print-human.js";
import { handleVaultCommand } from "../src/handlers/vault.js";
import { vaultStatus } from "../src/vault-sync.js";
import { runHub } from "./cli-subprocess-helpers.js";

type RefreshSections = NonNullable<Parameters<ReturnType<typeof makeStore>["refresh"]>[1]>["sections"];

async function hydratedVaultStore(label: string, db: Partial<FakeDbOptions> = {}) {
  const seed = seedWithSeatAPrivateResources();
  const queries: NonNullable<FakeDbOptions["queries"]> = [];
  const store = makeStore(seed, {
    rows: { ...vaultHealthRows(seed), resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows(20)] },
    queries,
    ...db
  });
  await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: hydrationSectionsForCliCommand(label) as RefreshSections });
  return { store, queries };
}

function healthVia(store: HubStore, command: string, actorId: string) {
  return handleVaultCommand({
    command,
    argv: [command],
    flags: { contextSource: VAULT_SOURCE_ALIAS, health: true, staleAfterDays: 30 },
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId
  }) as ReturnType<typeof vaultStatus>;
}

function humanLines(command: string, payload: unknown): string[] {
  const lines: string[] = [];
  printHuman(command, payload, (line) => lines.push(line));
  return lines;
}

describe("vault status --health on a store hydrated by the verb's own diet", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it.each(["vault-status", "vault:status"])("%s: loads the audience markings its read decision depends on", async (command) => {
    const { store, queries } = await hydratedVaultStore(command);
    expect(hydrationSectionsForCliCommand(command)).toContain("resourceAudience");
    expect(queries.some((query) => query.table === "resource_scope_bindings")).toBe(true);
    expect(store.snapshot().resourceMarkingHorizons).toEqual([expect.objectContaining({ workspaceId: WS, state: "complete" })]);
  });

  it.each(["vault-status", "vault:status"])("%s: a viewer seat is not shown, and does not count, another seat's private note", async (command) => {
    const { store } = await hydratedVaultStore(command);
    const result = healthVia(store, command, SEAT_B_ACTOR);

    // One shared note; seat A's private note (old, never re-indexed, one dangling link) is absent
    // from every counter, not merely from the total.
    expect(result.health).toEqual({
      basis: "last-synced",
      evaluatedAt: NOW,
      summary: { total: 1, unresolvedLinks: 0, stale: 1, needsReindex: 0 },
      skippedByReason: { attachment: 1, other: 1 }
    });
    expect(JSON.stringify(result)).not.toMatch(DOCUMENT_CANARY_PATTERN);
    expect(humanLines(command, result).join("\n")).not.toMatch(DOCUMENT_CANARY_PATTERN);
  });

  it("counts the private note for the seat that owns it, without naming it", async () => {
    const { store } = await hydratedVaultStore("vault-status");
    const result = healthVia(store, "vault-status", SEAT_A_ACTOR);

    expect(result.health?.summary).toEqual({ total: 2, unresolvedLinks: 1, stale: 2, needsReindex: 0 });
    // The owner may read the note, yet the summary still carries no title, body, path or link.
    expect(JSON.stringify(result)).not.toMatch(DOCUMENT_CANARY_PATTERN);
    expect(humanLines("vault-status", result).join("\n")).not.toMatch(DOCUMENT_CANARY_PATTERN);
  });

  it.each([
    ["viewer seat", SEAT_B_ACTOR],
    ["owning seat", SEAT_A_ACTOR],
    ["workspace owner", WORKSPACE_OWNER_ACTOR]
  ])("counts exactly the documents the gardener plans over for the %s", async (_label, actorId) => {
    const { store } = await hydratedVaultStore("vault-status");
    const { store: gardenerStore } = await hydratedVaultStore("document-gardener");
    const gardener = planDocumentGardener({
      dataset: gardenerStore.snapshot(), workspaceId: WS, projectId: PROJECT, actorId, surface: "cli",
      contextSourceId: VAULT_SOURCE_ID, staleAfterDays: 30, now: NOW
    });
    const summary = healthVia(store, "vault-status", actorId).health!.summary;

    expect(summary.total).toBe(gardener.assessments.length);
    expect(summary.unresolvedLinks).toBe(gardener.assessments.reduce((count, item) => count + item.unresolvedLinkCount, 0));
    expect(summary.stale).toBe(gardener.assessments.filter((item) => item.isStale).length);
    expect(summary.needsReindex).toBe(gardener.assessments.filter((item) => item.needsReindex).length);
  });

  it("keeps the health block to counts and fixed reason codes: no skip path, detail or free-text reason", async () => {
    const { store } = await hydratedVaultStore("vault-status");
    const result = healthVia(store, "vault-status", WORKSPACE_OWNER_ACTOR);

    expect(Object.keys(result.health!).sort()).toEqual(["basis", "evaluatedAt", "skippedByReason", "summary"]);
    expect(Object.values(result.health!.summary).every((value) => Number.isInteger(value))).toBe(true);
    expect(Object.values(result.health!.skippedByReason).every((value) => Number.isInteger(value))).toBe(true);
    expect(JSON.stringify(result.health)).not.toMatch(SKIP_CANARY_PATTERN);
    expect(JSON.stringify(result.health)).not.toMatch(DOCUMENT_CANARY_PATTERN);
    const lines = humanLines("vault-status", result).join("\n");
    expect(lines).not.toMatch(SKIP_CANARY_PATTERN);
    expect(lines).not.toMatch(DOCUMENT_CANARY_PATTERN);
    expect(lines).toContain("  skipped (attachment): 1");
    expect(lines).toContain("  skipped (other): 1");
  });
});

describe("vault status --health seat check", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
  const SEATLESS_ACTOR = "agent_vault_health_no_seat";

  function seatlessActor() {
    return {
      id: SEATLESS_ACTOR, ...scope, ownerId: "user_vault_health_no_seat", surface: "cli" as const,
      label: "No seat", displayName: "No seat", runtimeFamily: "coding-agent" as const,
      connectionMode: "cli" as const, capabilities: ["context-read" as const]
    };
  }

  function vaultSource() {
    return {
      id: "ctx_health_seat_fixture", ...scope, scope: "project" as const, type: "obsidian-vault" as const,
      name: "Seat Fixture Vault", alias: "health-seat-fixture", rootUri: "obsidian://health-seat-fixture",
      includeGlobs: ["**/*.md"], excludeGlobs: [], indexStrategy: "manual" as const, enabled: true,
      metadata: { vaultSync: { schemaVersion: 1, syncMode: "folder", manifest: {}, skipped: { "a.png": { reason: "attachment" } } } }
    };
  }

  it("refuses an actor without an active workspace seat instead of returning source-level counts", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.appendContextSource(vaultSource());
    store.appendActor(seatlessActor());
    store.upsertDocument({ ...scope, actorId: "agent_codex", contextSourceId: "ctx_health_seat_fixture", path: "notes/a.md", content: "# A" });
    const call = (actorId: string, health = true) =>
      vaultStatus({ ...scope, store, contextSourceId: "health-seat-fixture", health, actorId });

    expect(() => call(SEATLESS_ACTOR)).toThrow(/^vault status --health requires an actor with an active workspace seat\.$/);
    expect(() => call("agent_never_registered")).toThrow(/requires an actor with an active workspace seat/);
    // A viewer seat may ask; what it counts is still the audience decision (the demo workspace
    // defaults to private, so the owner's note is the owner's alone).
    expect(call("agent_readonly").health?.summary.total).toBe(0);
    expect(call("agent_codex").health?.summary.total).toBe(1);
    // The plain status payload is unchanged for callers that never ask for health.
    expect(call(SEATLESS_ACTOR, false)).not.toHaveProperty("health");
  });

  it("goes through the dispatcher's seat gate like `hub documents`: a viewer seat runs it, no seat is refused", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "serai-vault-health-seat-"));
    try {
      const storePath = join(fixtureRoot, "fixture.jsonl");
      const store = new JsonlHubStore(createDemoDataset(), storePath);
      store.appendContextSource(vaultSource());
      store.appendActor(seatlessActor());
      store.upsertDocument({ ...scope, actorId: "agent_codex", contextSourceId: "ctx_health_seat_fixture", path: "notes/a.md", content: "# A" });
      const run = (verb: string[], actor: string) => runHub(
        [...verb, "--json", "--workspace", "ws_demo", "--project", "proj_serai", "--actor", actor],
        { SERAI_STORE_PATH: storePath }, "", fixtureRoot
      );
      const health = ["vault", "status", "--health", "--contextSource", "health-seat-fixture"];

      const viewer = await run(health, "agent_readonly");
      expect(viewer.code, viewer.stderr).toBe(0);
      expect(JSON.parse(viewer.stdout)).toMatchObject({ health: { summary: { total: 0 }, skippedByReason: { attachment: 1 } } });
      const owner = await run(health, "agent_codex");
      expect(owner.code, owner.stderr).toBe(0);
      expect(JSON.parse(owner.stdout)).toMatchObject({ health: { summary: { total: 1 } } });
      expect((await run(["documents"], "agent_readonly")).code).toBe(0);

      // Plain `vault status` through the real dispatcher: the viewer seat gets the skip count but
      // not the skipped path, with or without --health; the workspace owner still gets the map.
      const plain = ["vault", "status", "--contextSource", "health-seat-fixture"];
      const viewerPlain = await run(plain, "agent_readonly");
      expect(viewerPlain.code, viewerPlain.stderr).toBe(0);
      expect(JSON.parse(viewerPlain.stdout)).toMatchObject({ skippedCount: 1, manifestCount: 0, syncMode: "folder" });
      expect(viewerPlain.stdout).not.toContain("a.png");
      expect(viewer.stdout).not.toContain("a.png");
      const ownerPlain = await run(plain, "agent_codex");
      expect(ownerPlain.code, ownerPlain.stderr).toBe(0);
      expect(JSON.parse(ownerPlain.stdout).source.metadata.vaultSync.skipped).toEqual({ "a.png": { reason: "attachment" } });

      for (const verb of [health, ["documents"]]) {
        const refused = await run(verb, SEATLESS_ACTOR);
        expect(refused.code, verb.join(" ")).toBe(1);
        expect(`${refused.stdout}\n${refused.stderr}`, verb.join(" ")).toMatch(/has no active workspace role in ws_demo/);
        expect(refused.stdout, verb.join(" ")).not.toContain('"health"');
      }
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  }, 120_000);
});

// Plain `vault status` (no --health) returns the context source. Its metadata holds the sync
// manifest, the skip list and the export manifest, each keyed by vault path, so the source handed
// to a seat that does not administer the workspace carries the counts and scalars only.
describe("vault status source path maps", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
  const SOURCE_ID = "ctx_status_path_maps_fixture";
  const SOURCE_ALIAS = "status-path-maps-fixture";
  const MANIFEST_PATH = ["notes", "PATHMAP-manifest-note.md"].join("/");
  const SKIPPED_PATH = ["attachments", "PATHMAP-skipped-file.png"].join("/");
  const EXPORTED_PATH = ["serai", "PATHMAP-exported-note.md"].join("/");
  const SKIP_DETAIL = "PATHMAP-skip-detail";
  const PATH_MAP_PATTERN = /PATHMAP-/;

  const vaultSync = () => ({
    schemaVersion: 1,
    syncMode: "folder",
    lastSyncedAt: "2026-10-01T00:00:00.000Z",
    lastSyncedCommitSha: "abc123",
    manifestHash: "hash_fixture",
    manifest: { [MANIFEST_PATH]: { documentId: "doc_fixture", contentHash: "hash_note" } },
    skipped: {
      [SKIPPED_PATH]: { reason: "attachment", detail: SKIP_DETAIL },
      "notes/second.md": { reason: "too-large" }
    }
  });
  const vaultExport = () => ({
    schemaVersion: 1,
    namespace: "serai",
    profile: "obsidian",
    lastExportedAt: "2026-10-02T00:00:00.000Z",
    lastExportCommitSha: "def456",
    manifest: { [EXPORTED_PATH]: { documentId: "doc_exported", contentHash: "hash_exported" } }
  });

  function storeWith(metadata: Record<string, unknown> | undefined, roles: SeatRole[] = []) {
    const dataset = createDemoDataset();
    const template = dataset.actors.find((actor) => actor.id === "agent_readonly")!;
    for (const role of roles) {
      dataset.members.push({
        id: `member_pathmap_${role}`, workspaceId: scope.workspaceId, userId: `user_pathmap_${role}`,
        role, status: "active", createdAt: "2026-10-01T00:00:00.000Z"
      });
      dataset.actors.push({ ...structuredClone(template), id: `agent_pathmap_${role}`, ownerId: `user_pathmap_${role}` });
    }
    const store = new InMemoryHubStore(dataset);
    store.appendContextSource({
      id: SOURCE_ID, ...scope, scope: "project", type: "obsidian-vault", name: "Path Map Vault", alias: SOURCE_ALIAS,
      rootUri: "obsidian://status-path-maps-fixture", includeGlobs: ["**/*.md"], excludeGlobs: [], indexStrategy: "manual",
      enabled: true, ...(metadata ? { metadata } : {})
    });
    return store;
  }
  const status = (store: HubStore, actorId?: string, health = false) =>
    vaultStatus({ ...scope, store, contextSourceId: SOURCE_ALIAS, actorId, health });
  const COUNTS = {
    manifestCount: 1,
    skippedCount: 2,
    syncMode: "folder",
    lastSyncedAt: "2026-10-01T00:00:00.000Z",
    lastSyncedCommitSha: "abc123",
    manifestHash: "hash_fixture",
    export: { namespace: "serai", profile: "obsidian", exportedCount: 1, lastExportedAt: "2026-10-02T00:00:00.000Z", lastExportCommitSha: "def456" }
  };

  it.each<[SeatRole, boolean]>([
    ["owner", true],
    ["admin", true],
    ["editor", false],
    ["operator", false],
    ["viewer", false]
  ])("a %s seat: path maps returned = %s, counts always", (role, mayRead) => {
    const store = storeWith({ vaultSync: vaultSync(), vaultExport: vaultExport() }, role === "owner" ? [] : [role]);
    const actorId = role === "owner" ? "agent_codex" : `agent_pathmap_${role}`;
    // The fixture seat really holds the role under test.
    expect(resolveActorAccess(store.snapshot(), scope.workspaceId, actorId).role).toBe(role);

    for (const health of [false, true]) {
      const result = status(store, actorId, health);
      expect(result).toMatchObject(COUNTS);
      expect(PATH_MAP_PATTERN.test(JSON.stringify(result))).toBe(mayRead);
      if (mayRead) {
        expect(result.source.metadata).toEqual({ vaultSync: vaultSync(), vaultExport: vaultExport() });
      } else {
        const { manifest: _syncManifest, skipped: _skipped, ...syncScalars } = vaultSync();
        const { manifest: _exportManifest, ...exportScalars } = vaultExport();
        expect(result.source.metadata).toEqual({ vaultSync: syncScalars, vaultExport: exportScalars });
      }
      // Everything about the source that is not a path map is the same for every seat.
      expect({ ...result.source, metadata: undefined }).toEqual({ ...status(store, "agent_codex").source, metadata: undefined });
    }
  });

  it.each([
    ["no actor", undefined],
    ["an actor without a workspace seat", "agent_pathmap_no_seat"],
    ["an actor that was never registered", "agent_never_registered"]
  ])("%s gets counts and no path map", (_label, actorId) => {
    const store = storeWith({ vaultSync: vaultSync(), vaultExport: vaultExport() });
    const template = store.snapshot().actors.find((actor) => actor.id === "agent_readonly")!;
    store.appendActor({ ...structuredClone(template), id: "agent_pathmap_no_seat", ownerId: "user_pathmap_no_seat" });

    const result = status(store, actorId);
    expect(result).toMatchObject(COUNTS);
    expect(JSON.stringify(result)).not.toMatch(PATH_MAP_PATTERN);
    expect(result.source.metadata?.vaultSync).not.toHaveProperty("manifest");
    expect(result.source.metadata?.vaultSync).not.toHaveProperty("skipped");
    expect(result.source.metadata?.vaultExport).not.toHaveProperty("manifest");
  });

  it("strips a copy: the stored source keeps its maps for the next sync and for an admin", () => {
    const store = storeWith({ vaultSync: vaultSync(), vaultExport: vaultExport() });
    const stripped = status(store, "agent_readonly");
    expect(JSON.stringify(stripped)).not.toMatch(PATH_MAP_PATTERN);

    const stored = store.snapshot().contextSources.find((source) => source.id === SOURCE_ID)!;
    expect(stored.metadata).toEqual({ vaultSync: vaultSync(), vaultExport: vaultExport() });
    expect(status(store, "agent_codex").source.metadata).toEqual({ vaultSync: vaultSync(), vaultExport: vaultExport() });
    // And a second viewer read is the same answer.
    expect(status(store, "agent_readonly")).toEqual(stripped);
  });

  it("keeps unrelated metadata keys and leaves a source without vault metadata as it is", () => {
    const extra = storeWith({ vaultSync: vaultSync(), owner: "team-knowledge", nested: { manifest: { kept: true } } });
    expect(status(extra, "agent_readonly").source.metadata).toMatchObject({ owner: "team-knowledge", nested: { manifest: { kept: true } } });
    expect(status(extra, "agent_readonly").source.metadata).not.toHaveProperty("vaultExport");

    const bare = storeWith(undefined);
    expect(status(bare, "agent_readonly")).toMatchObject({ manifestCount: 0, skippedCount: 0, syncMode: "git" });
    expect(status(bare, "agent_readonly").source).toEqual(status(bare, "agent_codex").source);
    expect(status(bare, "agent_readonly").export).toBeUndefined();
  });

  it.each([
    ["an array", ["manifest", "PATHMAP-array"]],
    ["a string", "PATHMAP-string"],
    ["null", null]
  ])("does not throw on malformed vault metadata (%s) and still reports zero counts", (_label, malformed) => {
    const store = storeWith({ vaultSync: malformed, vaultExport: malformed });
    const result = status(store, "agent_readonly");
    expect(result).toMatchObject({ manifestCount: 0, skippedCount: 0, syncMode: "git" });
    expect(result.export).toBeUndefined();
  });

  it("on a store hydrated by the verb's own diet, the handler hides the skip paths from a viewer and shows them to the owner", async () => {
    const plainVia = (store: HubStore, command: string, actorId: string, health: boolean) => handleVaultCommand({
      command, argv: [command], flags: { contextSource: VAULT_SOURCE_ALIAS, ...(health ? { health: true, staleAfterDays: 30 } : {}) },
      runtimeStore: store, workspaceId: WS, projectId: PROJECT, actorId
    }) as ReturnType<typeof vaultStatus>;

    for (const command of ["vault-status", "vault:status"]) {
      const { store } = await hydratedVaultStore(command);
      for (const health of [false, true]) {
        for (const actorId of [SEAT_B_ACTOR, SEAT_A_ACTOR]) {
          const result = plainVia(store, command, actorId, health);
          expect(result.skippedCount).toBe(2);
          expect(JSON.stringify(result)).not.toMatch(SKIP_CANARY_PATTERN);
          expect(humanLines(command, result).join("\n")).not.toMatch(SKIP_CANARY_PATTERN);
          expect(result.source.metadata?.vaultSync).toEqual({ schemaVersion: 1, syncMode: "folder", lastSyncedAt: expect.any(String) });
        }
        const owner = plainVia(store, command, WORKSPACE_OWNER_ACTOR, health);
        expect(owner.skippedCount).toBe(2);
        expect(JSON.stringify(owner.source)).toMatch(SKIP_CANARY_PATTERN);
        // The health block itself stays path-free even for the owner.
        if (health) expect(JSON.stringify(owner.health)).not.toMatch(SKIP_CANARY_PATTERN);
      }
    }
  });
});
