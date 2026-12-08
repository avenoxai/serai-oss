import { describe, expect, it } from "vitest";
import { hashProgramCallSpec } from "../src/fleet-conductor/program-call.js";
import {
  compareVerificationManifests,
  verificationCacheKey,
  type VerificationInputManifest
} from "../src/verification/input-manifest.js";

function manifest(): VerificationInputManifest {
  return {
    schemaVersion: 1, workspaceId: "workspace", projectId: "project", taskId: "task", generation: 1,
    criterionSnapshotDigest: "a".repeat(64), executionBase: "b".repeat(40), executionHead: "c".repeat(40),
    transportProfileDigest: "d".repeat(64), sandboxProfileDigest: "e".repeat(64),
    files: [
      { role: "verifier", path: "test/check.ts", source: "base", digest: "1".repeat(64) },
      { role: "config", path: "vitest.config.ts", source: "base", digest: "2".repeat(64) },
      { role: "fixture", path: "test/fixture.json", source: "base", digest: "3".repeat(64) },
      { role: "input", path: "src/result.ts", source: "head", digest: "4".repeat(64) }
    ],
    inputVersions: [{ id: "receipt-input", version: "revision-1", digest: "5".repeat(64) }]
  };
}

describe("verification input identity (Orvant C4)", () => {
  it("distinguishes changed checker bytes that an identical command specification cannot distinguish", () => {
    const before = manifest();
    const after = manifest();
    after.files[0]!.digest = "f".repeat(64); // a legitimate test-file claim can replace the checker
    const spec = { command: "pnpm exec vitest run test/check.ts", cwd: "/fixture", timeoutMinutes: 15 };
    expect(hashProgramCallSpec(spec)).toBe(hashProgramCallSpec({ ...spec }));
    expect(verificationCacheKey(before)).not.toBe(verificationCacheKey(after));
    expect(compareVerificationManifests(before, after)).toEqual([{
      code: "verification-input-drift", field: "files",
      expectedDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      observedDigest: expect.stringMatching(/^[a-f0-9]{64}$/)
    }]);
  });

  it("replays unchanged content identically and ignores set ordering without mutating callers", () => {
    const before = manifest();
    before.inputVersions.push({ id: "second", version: "2", digest: "6".repeat(64) });
    const after = structuredClone(before);
    after.files.reverse(); after.inputVersions.reverse();
    const snapshot = JSON.stringify(after);
    expect(compareVerificationManifests(before, after)).toEqual([]);
    expect(verificationCacheKey(before)).toBe(verificationCacheKey(after));
    expect(JSON.stringify(after)).toBe(snapshot);
    expect(verificationCacheKey(before)).toMatch(/^[a-f0-9]{64}$/);
  });

  it.each([
    ["workspaceId", "other-workspace"], ["projectId", "other-project"], ["taskId", "other-task"],
    ["generation", 2], ["criterionSnapshotDigest", "f".repeat(64)],
    ["executionBase", "f".repeat(40)], ["executionHead", "f".repeat(40)],
    ["transportProfileDigest", "f".repeat(64)], ["sandboxProfileDigest", "f".repeat(64)]
  ] as const)("binds %s", (field, value) => {
    const before = manifest(); const after = { ...manifest(), [field]: value };
    expect(compareVerificationManifests(before, after)).toHaveLength(1);
    expect(verificationCacheKey(before)).not.toBe(verificationCacheKey(after));
  });

  it.each(["verifier", "config", "fixture", "input"] as const)("detects changed, deleted and renamed %s", (role) => {
    for (const change of ["bytes", "missing", "removed", "renamed", "source"] as const) {
      const before = manifest(); const after = manifest();
      const file = after.files.find((entry) => entry.role === role)!;
      if (change === "bytes") file.digest = "f".repeat(64);
      if (change === "missing") file.digest = null;
      if (change === "removed") after.files = after.files.filter((entry) => entry !== file);
      if (change === "renamed") file.path = "renamed.ts";
      if (change === "source") file.source = file.source === "base" ? "head" : "base";
      expect(compareVerificationManifests(before, after).length).toBeGreaterThan(0);
      if (change === "missing" || (change === "removed" && role === "verifier")) {
        expect(() => verificationCacheKey(after)).toThrow("Invalid verification input manifest.");
      } else expect(verificationCacheKey(before)).not.toBe(verificationCacheKey(after));
    }
  });

  it.each(["version", "digest", "id"] as const)("binds declared input %s even when a revision label stays unchanged", (field) => {
    const before = manifest(); const after = manifest();
    after.inputVersions[0]![field] = field === "digest" ? "f".repeat(64) : "changed";
    expect(compareVerificationManifests(before, after)[0]?.field).toBe("inputVersions");
    expect(verificationCacheKey(before)).not.toBe(verificationCacheKey(after));
  });

  it("does not cache a missing input or even two identical unavailable observations", () => {
    const missing = manifest(); missing.inputVersions[0]!.digest = null;
    expect(() => verificationCacheKey(missing)).toThrow("Invalid verification input manifest.");
    expect(compareVerificationManifests(missing, missing)[0]?.field).toBe("invalid-manifest");
  });

  it.each([
    null, { generation: 0 }, { generation: 1.5 }, { generation: Number.MAX_SAFE_INTEGER + 1 },
    { schemaVersion: 2 }, { projectId: "" }, { workspaceId: " w " }, { taskId: "x".repeat(129) },
    { criterionSnapshotDigest: "caller prose" }, { executionHead: "HEAD" }, { files: [] },
    { inputVersions: [{ id: "x", version: "1", digest: "bad" }] },
    { sandboxProfileDigest: undefined }, { extra: "untrusted" }
  ])("fails closed on malformed or incomplete identity %j", (override) => {
    const bad = override === null ? null : { ...manifest(), ...override };
    expect(() => verificationCacheKey(bad as VerificationInputManifest)).toThrow("Invalid verification input manifest.");
    expect(compareVerificationManifests(manifest(), bad as VerificationInputManifest)).toEqual([{
      code: "verification-input-drift", field: "invalid-manifest", expectedDigest: null, observedDigest: null
    }]);
  });

  it.each(["../outside", "/absolute", "a/../b", "a//b", "./a", "a\\b", "a\nsecret", "a/", "C:/absolute"])(
    "rejects ambiguous or escaping file names %j", (path) => {
      const bad = manifest(); bad.files[0]!.path = path;
      expect(() => verificationCacheKey(bad)).toThrow("Invalid verification input manifest.");
    }
  );

  it("rejects duplicates, unknown roles, unknown file fields and excessive collections", () => {
    const variants = [manifest(), manifest(), manifest(), manifest(), manifest()];
    variants[0]!.files.push({ ...variants[0]!.files[0]! });
    variants[1]!.inputVersions.push({ ...variants[1]!.inputVersions[0]! });
    Object.assign(variants[2]!.files[0]!, { role: "command" });
    Object.assign(variants[3]!.files[0]!, { contents: "private source" });
    variants[4]!.files = Array.from({ length: 257 }, (_, i) => ({ ...manifest().files[0]!, path: `test/${i}.ts` }));
    for (const bad of variants) expect(() => verificationCacheKey(bad)).toThrow("Invalid verification input manifest.");
  });

  it("keeps drift deterministic and support-safe, including foreign scope", () => {
    const before = manifest(); const after = manifest();
    after.files[0]!.path = "private-customer/file.ts";
    after.inputVersions[0]!.id = "private-receipt";
    const first = compareVerificationManifests(before, after);
    expect(first).toEqual(compareVerificationManifests(before, after));
    expect(first.map((entry) => entry.field)).toEqual(["files", "inputVersions"]);
    expect(JSON.stringify(first)).not.toMatch(/private|customer|receipt|file\.ts/);
    after.workspaceId = "foreign-workspace";
    expect(compareVerificationManifests(before, after).map((entry) => entry.field)).toEqual(["scope"]);
  });

  it("admits the declared collection boundary and refuses excess input versions or UTF-8 payload bytes", () => {
    const bounded = manifest();
    bounded.files = Array.from({ length: 256 }, (_, i) => ({ ...manifest().files[0]!, path: `test/${i}.ts` }));
    bounded.inputVersions = Array.from({ length: 256 }, (_, i) => ({ id: `input-${i}`, version: "1", digest: "a".repeat(64) }));
    expect(verificationCacheKey(bounded)).toMatch(/^[a-f0-9]{64}$/);
    bounded.inputVersions.push({ id: "overflow", version: "1", digest: "a".repeat(64) });
    expect(() => verificationCacheKey(bounded)).toThrow("Invalid verification input manifest.");
    bounded.inputVersions = [];
    bounded.files.forEach((file, i) => { file.path = `${"界".repeat(500)}/${i}.ts`; });
    expect(() => verificationCacheKey(bounded)).toThrow("Invalid verification input manifest.");
  });

  it("requires a fresh generation identity rather than treating a new worker hash as the original baseline", () => {
    const accepted = manifest(); const fresh = manifest();
    fresh.generation = 2; fresh.files[0]!.digest = "f".repeat(64);
    expect(compareVerificationManifests(accepted, fresh).map((entry) => entry.field)).toEqual(["generation", "files"]);
    expect(compareVerificationManifests(fresh, structuredClone(fresh))).toEqual([]);
    expect(verificationCacheKey(accepted)).not.toBe(verificationCacheKey(fresh));
  });

  it("pins runtime-only SDK classification and the existing capability owners", async () => {
    const { VERIFICATION_INPUT_MANIFEST_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["kernel", "workflowTasks", "delegation"]);
    expect(impact.identity.disposition).toBe("runtime-only");
    expect(impact.hostCollection.disposition).toBe("runtime-only");
    expect(impact.identity.reason).toMatch(/no store method, resource kind or portable manifest field/i);
    expect(impact.hostCollection.reason).toMatch(/does not authorize/i);
  });
});
