import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashSecret, type ResolvedAgentEnrollment } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ENROLLMENT_CACHE_TTL_MS,
  enrollmentCacheDir,
  enrollmentCachePath,
  resolveAgentEnrollmentWithCache
} from "../src/enrollment-cache.js";

const TOKEN = "sat_enrollment_cache_secret_material_123456789";
const TOKEN_HASH = hashSecret(TOKEN);
const NOW = new Date("2026-07-19T12:00:00.000Z");

function enrollment(overrides: Partial<ResolvedAgentEnrollment> = {}): ResolvedAgentEnrollment {
  return {
    enrollmentId: "enroll_cache_test",
    agentId: "agent_codex",
    workspaceId: "ws_cache_test",
    projectId: "proj_cache_test",
    ownerId: "user_cache_test",
    surface: "codex",
    surfaces: ["codex"],
    status: "claimed",
    claimed: true,
    ...overrides
  };
}

describe("cold CLI enrollment cache", () => {
  let root: string;
  let homeDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-enrollment-cache-"));
    homeDir = join(root, "home");
    mkdirSync(homeDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("passes transient failure through without replaying the live retry owner", async () => {
    const expected = enrollment();
    const resolveLive = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("enrollment request timed out"), { name: "TimeoutError" }))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(expected);
    const sleep = vi.fn(async () => undefined);

    await expect(resolveAgentEnrollmentWithCache({
      resolveLive,
      tokenHash: TOKEN_HASH,
      homeDir,
      env: { SERAI_ENROLLMENT_CACHE: "off" },
      now: () => NOW,
      retry: { sleep, random: () => 0 }
    })).rejects.toThrow(/^enrollment request timed out$/);

    expect(resolveLive).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("fails a non-transient enrollment error immediately with its exact message", async () => {
    const resolveLive = vi.fn(async () => {
      throw new Error("resolve_agent_enrollment failed: invalid or revoked token");
    });

    await expect(resolveAgentEnrollmentWithCache({
      resolveLive,
      tokenHash: TOKEN_HASH,
      homeDir,
      env: { SERAI_ENROLLMENT_CACHE: "off" },
      retry: { sleep: vi.fn(async () => undefined) }
    })).rejects.toThrow(/^resolve_agent_enrollment failed: invalid or revoked token$/);

    expect(resolveLive).toHaveBeenCalledTimes(1);
  });

  it("uses a fresh cache hit without calling the live resolver", async () => {
    const expected = enrollment();
    const resolveLive = vi.fn(async () => expected);
    const options = { resolveLive, tokenHash: TOKEN_HASH, homeDir, now: () => NOW };

    await expect(resolveAgentEnrollmentWithCache(options)).resolves.toEqual(expected);
    await expect(resolveAgentEnrollmentWithCache(options)).resolves.toEqual(expected);

    expect(resolveLive).toHaveBeenCalledTimes(1);
  });

  it("forces a live resolution after the cache TTL expires", async () => {
    let current = NOW;
    const first = enrollment({ agentId: "agent_first" });
    const refreshed = enrollment({ agentId: "agent_refreshed" });
    const resolveLive = vi.fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(refreshed);
    const options = { resolveLive, tokenHash: TOKEN_HASH, homeDir, now: () => current };

    await expect(resolveAgentEnrollmentWithCache(options)).resolves.toEqual(first);
    current = new Date(NOW.getTime() + ENROLLMENT_CACHE_TTL_MS + 1);
    await expect(resolveAgentEnrollmentWithCache(options)).resolves.toEqual(refreshed);

    expect(resolveLive).toHaveBeenCalledTimes(2);
  });

  it("treats a corrupt cache file as a silent miss", async () => {
    const path = enrollmentCachePath(homeDir, TOKEN_HASH);
    mkdirSync(enrollmentCacheDir(homeDir), { recursive: true });
    writeFileSync(path, "{definitely-not-json", "utf8");
    const expected = enrollment();
    const resolveLive = vi.fn(async () => expected);

    await expect(resolveAgentEnrollmentWithCache({
      resolveLive,
      tokenHash: TOKEN_HASH,
      homeDir,
      now: () => NOW
    })).resolves.toEqual(expected);

    expect(resolveLive).toHaveBeenCalledTimes(1);
  });

  describe("an entry lost or cut short (declared loss: one extra live resolution)", () => {
    const wholeEntry = (): string => `${JSON.stringify({
      schemaVersion: 1,
      cachedAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + ENROLLMENT_CACHE_TTL_MS).toISOString(),
      enrollment: enrollment({ agentId: "agent_from_the_torn_file" })
    }, null, 2)}\n`;

    it.each([
      ["emptied (the name survived, the content did not)", () => ""],
      ["cut short inside the enrollment", () => wholeEntry().slice(0, wholeEntry().indexOf("ownerId"))],
      ["cut short by its last byte", () => wholeEntry().trimEnd().slice(0, -1)],
      ["whole JSON without the enrollment", () => JSON.stringify({ schemaVersion: 1, expiresAt: new Date(NOW.getTime() + 1_000).toISOString() })]
    ])("is a miss when %s: the live store answers and the entry is rewritten whole", async (_label, tear) => {
      const path = enrollmentCachePath(homeDir, TOKEN_HASH);
      mkdirSync(enrollmentCacheDir(homeDir), { recursive: true });
      writeFileSync(path, tear(), "utf8");
      const live = enrollment();
      const resolveLive = vi.fn(async () => live);

      await expect(resolveAgentEnrollmentWithCache({ resolveLive, tokenHash: TOKEN_HASH, homeDir, now: () => NOW }))
        .resolves.toEqual(live);
      expect(resolveLive).toHaveBeenCalledTimes(1);

      // Rewritten whole: the next invocation is served from disk, with the live identity.
      expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ schemaVersion: 1, enrollment: live });
      await expect(resolveAgentEnrollmentWithCache({ resolveLive, tokenHash: TOKEN_HASH, homeDir, now: () => NOW }))
        .resolves.toEqual(live);
      expect(resolveLive).toHaveBeenCalledTimes(1);
      expect(readdirSync(enrollmentCacheDir(homeDir))).toEqual([`${TOKEN_HASH}.json`]);
    });

    it.each([
      ["emptied", () => ""],
      ["cut short", () => wholeEntry().slice(0, wholeEntry().indexOf("ownerId"))]
    ])("never yields an identity from an entry that is %s when the live store rejects the token", async (_label, tear) => {
      const path = enrollmentCachePath(homeDir, TOKEN_HASH);
      mkdirSync(enrollmentCacheDir(homeDir), { recursive: true });
      const torn = tear();
      writeFileSync(path, torn, "utf8");

      await expect(resolveAgentEnrollmentWithCache({
        resolveLive: async () => null,
        tokenHash: TOKEN_HASH,
        homeDir,
        now: () => NOW
      })).resolves.toBeNull();
      expect(readFileSync(path, "utf8")).toBe(torn);
    });
  });

  it("bypasses both cache reads and writes when SERAI_ENROLLMENT_CACHE=off", async () => {
    const resolveLive = vi.fn(async () => enrollment());
    const options = {
      resolveLive,
      tokenHash: TOKEN_HASH,
      homeDir,
      env: { SERAI_ENROLLMENT_CACHE: "off" }
    };

    await resolveAgentEnrollmentWithCache(options);
    await resolveAgentEnrollmentWithCache(options);

    expect(resolveLive).toHaveBeenCalledTimes(2);
    expect(existsSync(enrollmentCacheDir(homeDir))).toBe(false);
  });

  it("bypasses both cache reads and writes under SERAI_RUNTIME_MODE=demo — demo scopes must never ride a durable-identity cache", async () => {
    const resolveLive = vi.fn(async () => enrollment());
    const options = {
      resolveLive,
      tokenHash: TOKEN_HASH,
      homeDir,
      env: { SERAI_RUNTIME_MODE: "demo" }
    };

    await resolveAgentEnrollmentWithCache(options);
    await resolveAgentEnrollmentWithCache(options);

    expect(resolveLive).toHaveBeenCalledTimes(2);
    expect(existsSync(enrollmentCacheDir(homeDir))).toBe(false);
  });

  it("never writes the raw durable token into the cache file", async () => {
    const resolveLive = vi.fn(async () => enrollment());

    await resolveAgentEnrollmentWithCache({
      resolveLive,
      tokenHash: TOKEN_HASH,
      homeDir,
      now: () => NOW
    });

    const files = readdirSync(enrollmentCacheDir(homeDir));
    expect(files).toEqual([`${TOKEN_HASH}.json`]);
    const written = readFileSync(join(enrollmentCacheDir(homeDir), files[0]!), "utf8");
    expect(written).not.toContain(TOKEN);
    expect(written).not.toMatch(/"token"\s*:/i);
  });

  it("keeps different durable token hashes in different cache entries", async () => {
    const secondHash = hashSecret("sat_enrollment_cache_other_secret_987654321");
    const resolveLive = vi.fn()
      .mockResolvedValueOnce(enrollment({ agentId: "agent_first" }))
      .mockResolvedValueOnce(enrollment({ agentId: "agent_second" }));

    await resolveAgentEnrollmentWithCache({ resolveLive, tokenHash: TOKEN_HASH, homeDir, now: () => NOW });
    await resolveAgentEnrollmentWithCache({ resolveLive, tokenHash: secondHash, homeDir, now: () => NOW });

    expect(new Set(readdirSync(enrollmentCacheDir(homeDir)))).toEqual(new Set([
      `${TOKEN_HASH}.json`,
      `${secondHash}.json`
    ]));
  });

  describe("provisional (unclaimed) enrollments", () => {
    const provisional = (overrides: Partial<ResolvedAgentEnrollment> = {}) => enrollment({
      workspaceId: "ws_holding",
      projectId: undefined,
      ownerId: "user_placeholder",
      status: "pending",
      claimed: false,
      ...overrides
    });

    function seedCacheFile(cached: unknown, expiresAt = new Date(NOW.getTime() + ENROLLMENT_CACHE_TTL_MS)) {
      mkdirSync(enrollmentCacheDir(homeDir), { recursive: true });
      writeFileSync(enrollmentCachePath(homeDir, TOKEN_HASH), JSON.stringify({
        schemaVersion: 1,
        cachedAt: NOW.toISOString(),
        expiresAt: expiresAt.toISOString(),
        enrollment: cached
      }), "utf8");
    }

    it("reads the live claim on the invocation right after an unclaimed resolution", async () => {
      const claimed = enrollment({ workspaceId: "ws_claimed", ownerId: "user_claimer" });
      const resolveLive = vi.fn()
        .mockResolvedValueOnce(provisional())
        .mockResolvedValueOnce(claimed);
      const options = { resolveLive, tokenHash: TOKEN_HASH, homeDir, now: () => NOW };

      await expect(resolveAgentEnrollmentWithCache(options)).resolves.toEqual(provisional());
      // Nothing provisional reached the disk.
      expect(existsSync(enrollmentCachePath(homeDir, TOKEN_HASH))).toBe(false);

      // Same instant, no TTL elapsed: the claim is visible, with the claimed workspace and owner.
      const second = await resolveAgentEnrollmentWithCache(options);
      expect(second).toEqual(claimed);
      expect(second).toMatchObject({ claimed: true, workspaceId: "ws_claimed", ownerId: "user_claimer" });
      expect(resolveLive).toHaveBeenCalledTimes(2);

      // The claimed record is the one that gets cached from here on.
      await expect(resolveAgentEnrollmentWithCache(options)).resolves.toEqual(claimed);
      expect(resolveLive).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["pending", provisional()],
      ["expired", provisional({ status: "expired" })],
      ["revoked", provisional({ status: "revoked" })],
      ["claimed flag without a claimed status", provisional({ claimed: true })],
      ["claimed status without the claimed flag", provisional({ status: "claimed" })]
    ])("never writes a %s resolution to the cache", async (_name, unsettled) => {
      const resolveLive = vi.fn(async () => unsettled);
      const options = { resolveLive, tokenHash: TOKEN_HASH, homeDir, now: () => NOW };

      await expect(resolveAgentEnrollmentWithCache(options)).resolves.toEqual(unsettled);
      await expect(resolveAgentEnrollmentWithCache(options)).resolves.toEqual(unsettled);

      expect(resolveLive).toHaveBeenCalledTimes(2);
      expect(existsSync(enrollmentCachePath(homeDir, TOKEN_HASH))).toBe(false);
    });

    it.each([
      ["pending", provisional()],
      ["revoked", provisional({ status: "revoked" })],
      ["claimed flag without a claimed status", provisional({ claimed: true })],
      ["claimed status without the claimed flag", provisional({ status: "claimed" })]
    ])("ignores an unexpired %s entry already on disk and asks the live store", async (_name, stale) => {
      seedCacheFile(stale);
      const claimed = enrollment({ workspaceId: "ws_claimed", ownerId: "user_claimer" });
      const resolveLive = vi.fn(async () => claimed);

      const resolved = await resolveAgentEnrollmentWithCache({ resolveLive, tokenHash: TOKEN_HASH, homeDir, now: () => NOW });

      expect(resolved).toEqual(claimed);
      expect(resolveLive).toHaveBeenCalledTimes(1);
      // The stale provisional entry was replaced by the claimed one.
      const onDisk = JSON.parse(readFileSync(enrollmentCachePath(homeDir, TOKEN_HASH), "utf8")) as { enrollment: ResolvedAgentEnrollment };
      expect(onDisk.enrollment).toEqual(claimed);
    });

    it("returns no identity when the live store rejects the token, even with a provisional entry on disk", async () => {
      seedCacheFile(provisional());
      const resolveLive = vi.fn(async () => null);

      await expect(resolveAgentEnrollmentWithCache({ resolveLive, tokenHash: TOKEN_HASH, homeDir, now: () => NOW })).resolves.toBeNull();
      expect(resolveLive).toHaveBeenCalledTimes(1);
    });

    it("does not let one token's unclaimed resolution disturb another token's claimed entry", async () => {
      const otherHash = hashSecret("sat_enrollment_cache_other_secret_987654321");
      const otherClaimed = enrollment({ agentId: "agent_other", workspaceId: "ws_other", ownerId: "user_other" });
      const resolveLive = vi.fn()
        .mockResolvedValueOnce(otherClaimed)
        .mockResolvedValueOnce(provisional())
        .mockResolvedValueOnce(provisional());

      await resolveAgentEnrollmentWithCache({ resolveLive, tokenHash: otherHash, homeDir, now: () => NOW });
      await expect(resolveAgentEnrollmentWithCache({ resolveLive, tokenHash: TOKEN_HASH, homeDir, now: () => NOW })).resolves.toEqual(provisional());
      // The unclaimed token is asked live again; it never borrows the other token's identity.
      await expect(resolveAgentEnrollmentWithCache({ resolveLive, tokenHash: TOKEN_HASH, homeDir, now: () => NOW })).resolves.toEqual(provisional());
      await expect(resolveAgentEnrollmentWithCache({ resolveLive, tokenHash: otherHash, homeDir, now: () => NOW })).resolves.toEqual(otherClaimed);

      expect(resolveLive).toHaveBeenCalledTimes(3);
      expect(readdirSync(enrollmentCacheDir(homeDir))).toEqual([`${otherHash}.json`]);
    });
  });
});
