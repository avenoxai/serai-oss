import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalMeasurementJson, captureFrontendBuildIdentity, captureMeasurementIdentity, compareMeasurementIdentity, hashMeasurementFiles, isMeasurementInputIdentity, measurementIdentityDigest } from "../src/measurement-identity.js";

// Happy-path roots must be ordinary paths: macOS may spell tmpdir through a symlink.
const roots: string[] = [];
function fixture(): string {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "serai-measurement-identity-"));
  roots.push(root);
  const files: Record<string, string> = {
    ".gitignore": "packages/core/dist/\n",
    "packages/core/src/index.ts": "export const candidate = 1;\n",
    "packages/core/dist/index.js": "export const candidate = 1;\n",
    "packages/bench/src/index.ts": "export const estimator = 'v1';\n",
    "packages/bench/corpus/case.json": '{"task":"one"}\n',
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n"
  };
  for (const [path, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), bytes);
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-b", "main");
  git("add", "--", ".gitignore", "packages/core/src/index.ts", "packages/bench/src/index.ts", "packages/bench/corpus/case.json", "pnpm-lock.yaml");
  git("-c", "user.name=Measurement tests", "-c", "user.email=measurement-tests@example.invalid", "commit", "-m", "fixture");
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("batch6 measurement canonical boundaries", () => {
  it.each(["object", "array"] as const)("refuses an ancestor %s cycle with an explicit diagnostic", (kind) => {
    const object: Record<string, unknown> = {};
    const array: unknown[] = [];
    object.self = object;
    array.push(array);
    expect(() => canonicalMeasurementJson(kind === "object" ? object : array)).toThrow(/circular|cycle/i);
  });

  it("allows repeated DAG nodes and remains safe as a one-argument map callback", () => {
    const shared = Object.freeze({ token: -0 });
    const dag = Object.freeze({ left: shared, right: shared });
    expect([dag, [shared, shared]].map(canonicalMeasurementJson)).toEqual([
      '{"left":{"token":0},"right":{"token":0}}', '[{"token":0},{"token":0}]'
    ]);
    expect(canonicalMeasurementJson(dag)).toBe(canonicalMeasurementJson({ left: { token: 0 }, right: { token: 0 } }));
  });

  // v1 retains its locale comparator; binary ordering would require a recipe revision.
  it("preserves the existing v1 object-key order recursively", () => {
    expect(canonicalMeasurementJson({ a: { z: 1, Z: 2 }, B: 3 })).toBe('{"a":{"z":1,"Z":2},"B":3}');
  });

  it("preserves existing v1 mixed-key digest bytes rather than silently adopting binary ordering", () => {
    const binary = '{"B":2,"a":1}';
    const legacy = '{"a":1,"B":2}';
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    expect(digest(binary)).not.toBe(digest(legacy));
    expect(measurementIdentityDigest({ a: 1, ignored: undefined, B: 2 })).toBe(digest(legacy));
  });

  it("preserves finite JSON and ordinary lowercase-key digest bytes", () => {
    const expected = '{"a":[null,false,"value",0],"b":2}';
    expect(canonicalMeasurementJson({ b: 2, a: [null, false, "value", -0], omitted: undefined })).toBe(expected);
    expect(measurementIdentityDigest({ b: 2, a: [null, false, "value", -0] }))
      .toBe(createHash("sha256").update(expected).digest("hex"));
    for (const value of [NaN, Infinity, -Infinity]) {
      expect(() => canonicalMeasurementJson({ value })).toThrow(/finite JSON values/);
    }
  });
});

describe("measurement candidate identities", () => {
  it("detects a changed configured tokenizer mode without reading arbitrary environment data", () => {
    const root = fixture();
    const previous = process.env.SERAI_TOKENIZER_FAST_ESTIMATE;
    try {
      delete process.env.SERAI_TOKENIZER_FAST_ESTIMATE;
      const before = captureMeasurementIdentity(root);
      process.env.SERAI_TOKENIZER_FAST_ESTIMATE = "1";
      const after = captureMeasurementIdentity(root);
      expect(compareMeasurementIdentity(before, after).reasons).toEqual(["environmentDigest changed"]);
    } finally {
      if (previous === undefined) delete process.env.SERAI_TOKENIZER_FAST_ESTIMATE;
      else process.env.SERAI_TOKENIZER_FAST_ESTIMATE = previous;
    }
  });
  it("requires a concrete Git object identity for admission", () => {
    const identity = captureMeasurementIdentity(fixture());
    expect(isMeasurementInputIdentity({ ...identity, git: { ...identity.git, head: "candidate" } })).toBe(false);
    expect(compareMeasurementIdentity({ ...identity, git: { ...identity.git, head: "unknown" } }, identity).stable).toBe(false);
  });

  it("binds frontend production outputs while excluding mutable build caches", () => {
    const root = fixture();
    expect(captureFrontendBuildIdentity(root).digest).toBeNull();
    for (const path of ["BUILD_ID", "app-build-manifest.json", "routes-manifest.json", "prerender-manifest.json", "static/chunks/app.js", "server/app/page.js", "cache/webpack/state"]) {
      const file = join(root, "apps/web/.next", path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, path);
    }
    const before = captureFrontendBuildIdentity(root);
    expect(before.errors).toEqual([]);
    writeFileSync(join(root, "apps/web/.next/cache/webpack/state"), "new cache");
    expect(captureFrontendBuildIdentity(root)).toEqual(before);
    writeFileSync(join(root, "apps/web/.next/static/chunks/app.js"), "different served client");
    const clientChanged = captureFrontendBuildIdentity(root);
    expect(clientChanged.digest).not.toBe(before.digest);
    writeFileSync(join(root, "apps/web/.next/server/app/page.js"), "different served server");
    expect(captureFrontendBuildIdentity(root).digest).not.toBe(clientChanged.digest);
  });

  it("captures a stable clean candidate and independently identifies dirty bytes", () => {
    const root = fixture();
    const clean = captureMeasurementIdentity(root);
    expect(clean.schemaVersion).toBe("serai.measurement-inputs.v2");
    expect(clean.errors).toEqual([]);
    expect(clean.git.dirty).toBe(false);
    expect(isMeasurementInputIdentity(clean)).toBe(true);
    expect(compareMeasurementIdentity(clean, captureMeasurementIdentity(root))).toEqual({ stable: true, reasons: [] });
    writeFileSync(join(root, "packages/core/src/index.ts"), "export const candidate = 2;\n");
    const firstDirty = captureMeasurementIdentity(root);
    writeFileSync(join(root, "packages/core/src/index.ts"), "export const candidate = 3;\n");
    const secondDirty = captureMeasurementIdentity(root);
    expect(firstDirty.git).toEqual(secondDirty.git);
    expect(firstDirty.git.dirty).toBe(true);
    expect(compareMeasurementIdentity(firstDirty, secondDirty)).toMatchObject({ stable: false, reasons: expect.arrayContaining(["sourceDigest changed"]) });
  });

  it("detects changed ignored built inputs while HEAD and clean state are unchanged", () => {
    const root = fixture();
    const before = captureMeasurementIdentity(root);
    writeFileSync(join(root, "packages/core/dist/index.js"), "export const candidate = 999;\n");
    const after = captureMeasurementIdentity(root);
    expect(after.git).toEqual(before.git);
    expect(after.git.dirty).toBe(false);
    expect(compareMeasurementIdentity(before, after)).toMatchObject({ stable: false, reasons: ["buildDigest changed"] });
  });

  it("binds workload bytes and dependency inputs without conflating them with code revision", () => {
    const root = fixture();
    const before = captureMeasurementIdentity(root);
    writeFileSync(join(root, "packages/bench/corpus/case.json"), '{"task":"changed"}\n');
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: 'different'\n");
    const after = captureMeasurementIdentity(root);
    expect(after.git.head).toBe(before.git.head);
    expect(after.sourceDigest).not.toBe(before.sourceDigest);
    expect(after.dependencyDigest).not.toBe(before.dependencyDigest);
  });

  it("keeps an estimator recipe stable across candidate changes and breaks on an estimator edit", () => {
    const root = fixture();
    const paths = ["packages/bench/src/index.ts", "packages/bench/corpus/case.json"];
    const before = hashMeasurementFiles(root, paths);
    writeFileSync(join(root, "packages/core/src/index.ts"), "export const candidate = 2;\n");
    expect(hashMeasurementFiles(root, paths)).toEqual(before);
    writeFileSync(join(root, "packages/bench/src/index.ts"), "export const estimator = 'v2';\n");
    expect(hashMeasurementFiles(root, paths).digest).not.toBe(before.digest);
  });

  it("refuses directory links before traversing their source inputs", () => {
    const root = fixture();
    const link = "packages/bench/src/redirect-dir";
    symlinkSync(join(root, "packages/core/src"), join(root, link), process.platform === "win32" ? "junction" : "dir");
    expect(lstatSync(join(root, link)).isSymbolicLink()).toBe(true);
    const identity = captureMeasurementIdentity(root);
    expect(identity.sourceDigest).toBeNull();
    expect(identity.errors).toContain(`source: Symlink input refused: ${link}`);
  });

  it("refuses missing required builds, symlinks, unsafe recipes and unknown identities", () => {
    const root = fixture();
    rmSync(join(root, "packages/core/dist"), { recursive: true });
    expect(captureMeasurementIdentity(root).errors).toContain("Required measurement input unavailable: packages/core/dist");
    let link = "packages/bench/src/redirect.ts";
    try {
      symlinkSync(join(root, "pnpm-lock.yaml"), join(root, link));
    } catch (error) {
      // Non-elevated Windows may deny file links; a junction still exercises link refusal.
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      link = "packages/bench/src/redirect-dir";
      symlinkSync(join(root, "packages/core/src"), join(root, link), "junction");
    }
    expect(lstatSync(join(root, link)).isSymbolicLink()).toBe(true);
    const identity = captureMeasurementIdentity(root);
    expect(identity.sourceDigest).toBeNull();
    expect(identity.errors).toContain(`source: Symlink input refused: ${link}`);
    expect(hashMeasurementFiles(root, ["../elsewhere"]).digest).toBeNull();
    expect(compareMeasurementIdentity({}, {})).toMatchObject({ stable: false });
  });
});
