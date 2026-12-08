import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { enrollAgentInDataset, hashClaimCode, hashSecret } from "../src/agent-enrollment.js";
import { createDemoDataset } from "../src/fixtures.js";
import { JsonlHubStore } from "../src/store.js";
import { openSqliteDatabase } from "../src/store/sqlite-schema.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { AgentEnrollment, HubDataset } from "../src/types.js";

// The enrollment "last seen" touch is coalesced in EventSourcedHubStore, which both local
// backends share. These tests hold the two backends to the same rule: a resolve inside the
// window journals nothing and changes nothing, so a replay of the journal always lands on the
// live value; a stored value the window cannot be measured from is refreshed, not kept.

type Backend = "jsonl" | "sqlite";
type TouchStore = (JsonlHubStore | SqliteHubStore) & { close?: () => void };

describe.each<Backend>(["jsonl", "sqlite"])("enrollment touch coalescing on the %s store", (backend) => {
  let directory = "";
  let filePath = "";
  const opened: TouchStore[] = [];
  const tokenHash = hashSecret(["sat", "FAKE_TEST_TOKEN_touch_coalescing"].join("_"));

  beforeEach(() => {
    vi.useFakeTimers();
    directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-enrollment-touch-")));
    filePath = join(directory, backend === "jsonl" ? "events.jsonl" : "hub.sqlite");
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const store of opened.splice(0)) {
      try {
        store.close?.();
      } catch {
        // A test may already have closed it.
      }
    }
    rmSync(directory, { recursive: true, force: true });
  });

  /** A seed that already holds one enrollment, so a test can choose its stored state. */
  function seedWithEnrollment(edit: (enrollment: AgentEnrollment) => void): { seed: HubDataset; id: string } {
    const seed = createDemoDataset();
    const enrolled = enrollAgentInDataset(seed, {
      surface: "codex",
      label: "Touch",
      displayName: "Touch",
      tokenHash,
      tokenPreview: "sat_…cing",
      claimCodeHash: hashClaimCode("SERAI-TOUC-HCOA-LESC"),
      claimCodePreview: "…LESC",
      now: "2026-10-05T01:00:00.000Z"
    });
    const stored = seed.agentEnrollments.find((item) => item.id === enrolled.enrollment.id);
    if (!stored) throw new Error("seed enrollment was not materialized");
    edit(stored);
    return { seed, id: stored.id };
  }

  function open(seed: HubDataset): TouchStore {
    const store: TouchStore = backend === "jsonl"
      ? new JsonlHubStore(structuredClone(seed), filePath)
      : new SqliteHubStore(structuredClone(seed), filePath);
    opened.push(store);
    return store;
  }

  function touchEvents(): Array<{ enrollmentId: string; lastUsedAt: string }> {
    if (backend === "jsonl") {
      if (!existsSync(filePath)) return [];
      return readFileSync(filePath, "utf8").split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as { type: string; enrollmentId: string; lastUsedAt: string })
        .filter((event) => event.type === "agent_enrollment_resolved");
    }
    const observer = openSqliteDatabase(filePath, { createIfMissing: false });
    try {
      return (observer.prepare(
        "SELECT payload_json FROM store_events WHERE event_type = 'agent_enrollment_resolved' ORDER BY sequence"
      ).all() as Array<{ payload_json: string }>).map((row) => JSON.parse(row.payload_json));
    } finally {
      observer.close();
    }
  }

  /** Every canonical event on the file, whatever its type. */
  function journalLength(): number {
    if (backend === "jsonl") {
      return existsSync(filePath) ? readFileSync(filePath, "utf8").split("\n").filter(Boolean).length : 0;
    }
    const observer = openSqliteDatabase(filePath, { createIfMissing: false });
    try {
      return (observer.prepare("SELECT count(*) AS value FROM store_events").get() as { value: number }).value;
    } finally {
      observer.close();
    }
  }

  const lastUsedAt = (store: TouchStore, id: string) =>
    store.snapshot().agentEnrollments.find((item) => item.id === id)?.lastUsedAt;

  it("journals the first use, nothing inside the window, and replays to the live value", async () => {
    const { seed, id } = seedWithEnrollment(() => undefined);
    const store = open(seed);
    expect(lastUsedAt(store, id)).toBeUndefined();

    vi.setSystemTime(new Date("2026-10-05T02:00:00.000Z"));
    const first = await store.resolveAgentEnrollment(tokenHash);
    vi.setSystemTime(new Date("2026-10-05T02:04:59.999Z"));
    const inside = await store.resolveAgentEnrollment(tokenHash);

    // A coalesced resolve still authenticates: it returns the same identity.
    expect(inside).toEqual(first);
    expect(first?.enrollmentId).toBe(id);
    expect(touchEvents()).toEqual([
      { type: "agent_enrollment_resolved", enrollmentId: id, lastUsedAt: "2026-10-05T02:00:00.000Z" }
    ]);
    expect(lastUsedAt(store, id)).toBe("2026-10-05T02:00:00.000Z");

    store.close?.();
    expect(lastUsedAt(open(seed), id)).toBe("2026-10-05T02:00:00.000Z");
  });

  it("journals again once the window has elapsed, in order", async () => {
    const { seed, id } = seedWithEnrollment(() => undefined);
    const store = open(seed);
    for (const at of ["2026-10-05T02:00:00.000Z", "2026-10-05T02:05:00.000Z", "2026-10-05T02:07:00.000Z", "2026-10-05T02:10:00.000Z"]) {
      vi.setSystemTime(new Date(at));
      await store.resolveAgentEnrollment(tokenHash);
    }
    expect(touchEvents().map((event) => event.lastUsedAt)).toEqual([
      "2026-10-05T02:00:00.000Z",
      "2026-10-05T02:05:00.000Z",
      "2026-10-05T02:10:00.000Z"
    ]);
    store.close?.();
    expect(lastUsedAt(open(seed), id)).toBe("2026-10-05T02:10:00.000Z");
  });

  it.each([
    ["an unparseable stored timestamp", "not-a-timestamp"],
    ["an empty stored timestamp", ""],
    ["a stored timestamp ahead of the clock", "2026-10-05T09:00:00.000Z"]
  ])("refreshes %s instead of coalescing against it", async (_label, stored) => {
    const { seed, id } = seedWithEnrollment((enrollment) => { enrollment.lastUsedAt = stored; });
    const store = open(seed);
    vi.setSystemTime(new Date("2026-10-05T02:00:00.000Z"));
    await store.resolveAgentEnrollment(tokenHash);
    expect(touchEvents().map((event) => event.lastUsedAt)).toEqual(["2026-10-05T02:00:00.000Z"]);
    expect(lastUsedAt(store, id)).toBe("2026-10-05T02:00:00.000Z");
    store.close?.();
    expect(lastUsedAt(open(seed), id)).toBe("2026-10-05T02:00:00.000Z");
  });

  it("coalesces across two stores on one file: a peer's touch closes the window for the other", async () => {
    const { seed, id } = seedWithEnrollment(() => undefined);
    const first = open(seed);
    const second = open(seed);

    vi.setSystemTime(new Date("2026-10-05T02:00:00.000Z"));
    await first.resolveAgentEnrollment(tokenHash);
    // The second store has never seen a touch in RAM; only the file says the window is open.
    vi.setSystemTime(new Date("2026-10-05T02:01:00.000Z"));
    expect((await second.resolveAgentEnrollment(tokenHash))?.enrollmentId).toBe(id);
    expect(lastUsedAt(second, id)).toBe("2026-10-05T02:00:00.000Z");
    expect(touchEvents().map((event) => event.lastUsedAt)).toEqual(["2026-10-05T02:00:00.000Z"]);

    vi.setSystemTime(new Date("2026-10-05T02:05:00.000Z"));
    await second.resolveAgentEnrollment(tokenHash);
    vi.setSystemTime(new Date("2026-10-05T02:05:30.000Z"));
    await first.resolveAgentEnrollment(tokenHash);
    expect(touchEvents().map((event) => event.lastUsedAt)).toEqual([
      "2026-10-05T02:00:00.000Z",
      "2026-10-05T02:05:00.000Z"
    ]);
    expect(lastUsedAt(first, id)).toBe("2026-10-05T02:05:00.000Z");
  });

  it("sees a peer's revoke on a resolve inside the window", async () => {
    const { seed, id } = seedWithEnrollment(() => undefined);
    const first = open(seed);
    const peer = open(seed);

    vi.setSystemTime(new Date("2026-10-05T02:00:00.000Z"));
    expect((await first.resolveAgentEnrollment(tokenHash))?.enrollmentId).toBe(id);
    vi.setSystemTime(new Date("2026-10-05T02:01:00.000Z"));
    await peer.revokeAgentEnrollment({ enrollmentId: id, tokenHash, now: "2026-10-05T02:01:00.000Z" });

    vi.setSystemTime(new Date("2026-10-05T02:02:00.000Z"));
    expect(await first.resolveAgentEnrollment(tokenHash)).toBeNull();
    expect(touchEvents().map((event) => event.lastUsedAt)).toEqual(["2026-10-05T02:00:00.000Z"]);
  });

  it("still restores a missing native route on a resolve inside the window, without a touch", async () => {
    let workspaceId = "";
    const { seed, id } = seedWithEnrollment((enrollment) => {
      enrollment.lastUsedAt = "2026-10-05T01:59:00.000Z";
      workspaceId = enrollment.provisionalWorkspaceId ?? "";
    });
    const native = seed.tools.filter((tool) => tool.workspaceId === workspaceId);
    expect(native.length).toBeGreaterThan(1);
    const removed = native[0]!;
    seed.tools = seed.tools.filter((tool) => tool.id !== removed.id);
    const store = open(seed);
    const toolIds = (target: TouchStore) => target.snapshot().tools.map((tool) => tool.id);
    expect(toolIds(store)).not.toContain(removed.id);

    vi.setSystemTime(new Date("2026-10-05T02:00:00.000Z"));
    expect((await store.resolveAgentEnrollment(tokenHash))?.enrollmentId).toBe(id);
    expect(toolIds(store)).toContain(removed.id);
    expect(touchEvents()).toEqual([]);
    expect(lastUsedAt(store, id)).toBe("2026-10-05T01:59:00.000Z");

    // Nothing is left to restore, so the next resolve writes nothing at all.
    const before = journalLength();
    await store.resolveAgentEnrollment(tokenHash);
    expect(journalLength()).toBe(before);
    store.close?.();
    expect(toolIds(open(seed))).toContain(removed.id);
  });

  it("neither resolves nor touches a revoked enrollment or an unknown token", async () => {
    const { seed, id } = seedWithEnrollment((enrollment) => {
      enrollment.status = "revoked";
      enrollment.lastUsedAt = "2026-10-05T01:30:00.000Z";
    });
    const store = open(seed);
    vi.setSystemTime(new Date("2026-10-05T03:00:00.000Z"));
    expect(await store.resolveAgentEnrollment(tokenHash)).toBeNull();
    expect(await store.resolveAgentEnrollment(hashSecret("sat_unknown_touch_token"))).toBeNull();
    expect(touchEvents()).toEqual([]);
    expect(lastUsedAt(store, id)).toBe("2026-10-05T01:30:00.000Z");
  });
});

describe("a coalesced enrollment resolve on the sqlite store takes no write transaction", () => {
  let directory = "";
  let filePath = "";
  const tokenHash = hashSecret(["sat", "FAKE_TEST_TOKEN_touch_read_only"].join("_"));

  beforeEach(() => {
    vi.useFakeTimers();
    directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-enrollment-read-")));
    filePath = join(directory, "hub.sqlite");
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  });

  it("answers while a peer holds the writer lock, and only a due touch waits for it", async () => {
    const seed = createDemoDataset();
    const enrolled = enrollAgentInDataset(seed, {
      surface: "codex",
      label: "Read",
      displayName: "Read",
      tokenHash,
      tokenPreview: "sat_…only",
      claimCodeHash: hashClaimCode("SERAI-READ-ONLY-RESO"),
      claimCodePreview: "…RESO",
      now: "2026-10-05T01:00:00.000Z"
    });
    // No busy wait: a write transaction behind a held writer lock fails at once.
    const store = new SqliteHubStore(structuredClone(seed), filePath, { busyTimeoutMs: 0 });
    const peer = openSqliteDatabase(filePath, { createIfMissing: false });
    try {
      vi.setSystemTime(new Date("2026-10-05T02:00:00.000Z"));
      const first = await store.resolveAgentEnrollment(tokenHash);
      expect(first?.enrollmentId).toBe(enrolled.enrollment.id);

      peer.exec("BEGIN IMMEDIATE");
      vi.setSystemTime(new Date("2026-10-05T02:03:00.000Z"));
      expect(await store.resolveAgentEnrollment(tokenHash)).toEqual(first);
      expect(await store.resolveAgentEnrollment(hashSecret("sat_unknown_read_token"))).toBeNull();
      expect(await store.resolveAgentEnrollmentPoint(tokenHash)).toEqual({ state: "found", value: first });

      // Once the window has elapsed the touch is a real write and still needs the lock.
      vi.setSystemTime(new Date("2026-10-05T02:05:00.000Z"));
      await expect(store.resolveAgentEnrollment(tokenHash)).rejects.toMatchObject({ code: "SQLITE_BUSY" });
      peer.exec("ROLLBACK");
      expect(await store.resolveAgentEnrollment(tokenHash)).toEqual(first);
      expect(store.snapshot().agentEnrollments.find((item) => item.id === enrolled.enrollment.id)?.lastUsedAt)
        .toBe("2026-10-05T02:05:00.000Z");
    } finally {
      if (peer.inTransaction) peer.exec("ROLLBACK");
      peer.close();
      store.close();
    }
  });
});
