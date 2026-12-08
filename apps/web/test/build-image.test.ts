// Unit coverage for the container-image build entry point.
//
// The image build stage has no .git, no packages/core/src and no measurement
// harness, so it cannot run scripts/build-with-provenance.mjs. build-image.mjs
// gives `next build` the 64-hex BUILD_ID digest it demands, derived only from
// files that exist in that stage — and never writes provenance, so an image
// build cannot be mistaken for a certified one.

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  WEB_BUILD_ID_ARTIFACT,
  WEB_BUILD_PROVENANCE_ARTIFACT,
  WEB_IMAGE_BUILD_INPUT_PATHS,
  buildWebImage,
  compareCodeUnits,
  computeImageBuildInputDigest,
  imageProvenanceArtifactPath,
  publicEnvironmentInputs,
  runBuildCommand
} from "../scripts/build-image.mjs";

const require = createRequire(import.meta.url);
const observation = require("../scripts/build-observation.cjs");

const IMAGE_ENV = {
  NODE_ENV: "production",
  NEXT_PUBLIC_SUPABASE_URL: "https://example.invalid",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-FAKE",
  NEXT_PUBLIC_APP_URL: "https://app.example.invalid"
} as NodeJS.ProcessEnv;

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

/** A tree holding exactly the input set the image build hashes. */
function fixtureRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "serai-web-image-build-"));
  roots.push(root);
  for (const relative of WEB_IMAGE_BUILD_INPUT_PATHS) {
    if (path.extname(relative) !== "") write(root, relative, `contents of ${relative}\n`);
    else write(root, path.posix.join(relative, "index.js"), `contents of ${relative}/index.js\n`);
  }
  return root;
}

function writeBuildId(root: string, buildId: string): void {
  write(root, path.posix.join("apps/web", WEB_BUILD_ID_ARTIFACT), `${buildId}\n`);
}

/** Stands in for `next build`: records what it was handed, writes the BUILD_ID. */
function recordingRunner(root: string, options: { status?: number; buildId?: (digest: string) => string } = {}) {
  const calls: string[] = [];
  const runNextBuild = (digest: string) => {
    calls.push(digest);
    const status = options.status ?? 0;
    if (status === 0) writeBuildId(root, options.buildId ? options.buildId(digest) : digest);
    return status;
  };
  return { calls, runNextBuild };
}

describe("computeImageBuildInputDigest", () => {
  it("produces a 64-character lowercase hex digest", () => {
    const digest = computeImageBuildInputDigest(fixtureRoot(), IMAGE_ENV);

    expect(digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("is stable across repeated observation of the same tree", () => {
    const root = fixtureRoot();

    expect(computeImageBuildInputDigest(root, IMAGE_ENV)).toBe(computeImageBuildInputDigest(root, IMAGE_ENV));
  });

  it("is identical for two trees with identical content in different locations", () => {
    // Nothing absolute (path prefix, inode, mtime) may leak into the digest, or
    // the same commit would produce different BUILD_IDs on different machines.
    expect(computeImageBuildInputDigest(fixtureRoot(), IMAGE_ENV)).toBe(
      computeImageBuildInputDigest(fixtureRoot(), IMAGE_ENV)
    );
  });

  it.each([
    ["a copied source file", "apps/web/lib/index.js"],
    ["a config file", "apps/web/next.config.mjs"],
    ["the entry point itself", "apps/web/scripts/build-image.mjs"],
    ["the built core artifact", "packages/core/dist/index.js"],
    ["the lockfile", "pnpm-lock.yaml"]
  ])("changes when %s changes", (_label, relative) => {
    const root = fixtureRoot();
    const before = computeImageBuildInputDigest(root, IMAGE_ENV);
    write(root, relative, "mutated\n");

    expect(computeImageBuildInputDigest(root, IMAGE_ENV)).not.toBe(before);
  });

  it("changes when a file is added to a copied directory", () => {
    const root = fixtureRoot();
    const before = computeImageBuildInputDigest(root, IMAGE_ENV);
    write(root, "apps/web/components/new-card.js", "export const card = 1;\n");

    expect(computeImageBuildInputDigest(root, IMAGE_ENV)).not.toBe(before);
  });

  it("ignores files outside the input set so unrelated commits keep the Docker layer cache", () => {
    const root = fixtureRoot();
    const before = computeImageBuildInputDigest(root, IMAGE_ENV);
    write(root, "docs/DEPLOY.md", "# deploy\n");
    write(root, "apps/web/test/some.test.ts", "it('x', () => {});\n");
    write(root, "packages/core/src/index.ts", "export const value = 1;\n");

    expect(computeImageBuildInputDigest(root, IMAGE_ENV)).toBe(before);
  });

  it("binds the digest to the NEXT_PUBLIC_* values inlined into the client bundle", () => {
    const root = fixtureRoot();
    const before = computeImageBuildInputDigest(root, IMAGE_ENV);

    expect(computeImageBuildInputDigest(root, { ...IMAGE_ENV, NEXT_PUBLIC_APP_URL: "https://other.invalid" })).not.toBe(
      before
    );
    expect(computeImageBuildInputDigest(root, { ...IMAGE_ENV, NEXT_PUBLIC_AUTH_PROVIDERS: "" })).not.toBe(before);
    expect(computeImageBuildInputDigest(root, { ...IMAGE_ENV, SERAI_SERVICE_ROLE_HINT: "ignored" })).toBe(before);
  });

  it("orders the public environment deterministically regardless of insertion order", () => {
    const forward = publicEnvironmentInputs({ NODE_ENV: "production", NEXT_PUBLIC_A: "1", NEXT_PUBLIC_B: "2", OTHER: "3" });
    const reversed = publicEnvironmentInputs({ NODE_ENV: "production", NEXT_PUBLIC_B: "2", NEXT_PUBLIC_A: "1", OTHER: "3" });

    expect(forward).toEqual([
      { key: "NEXT_PUBLIC_A", value: "1" },
      { key: "NEXT_PUBLIC_B", value: "2" }
    ]);
    expect(reversed).toEqual(forward);
  });

  it("refuses a missing input instead of hashing a short tree", () => {
    const root = fixtureRoot();
    rmSync(path.join(root, "apps/web/middleware.ts"));

    expect(() => computeImageBuildInputDigest(root, IMAGE_ENV)).toThrow(
      /image build input missing: apps\/web\/middleware\.ts/
    );
  });

  it("refuses a symlinked input rather than hashing whatever it points at", () => {
    const root = fixtureRoot();
    rmSync(path.join(root, "apps/web/instrumentation.ts"));
    symlinkSync(path.join(root, "apps/web/middleware.ts"), path.join(root, "apps/web/instrumentation.ts"));

    expect(() => computeImageBuildInputDigest(root, IMAGE_ENV)).toThrow(
      /image build input must not be a symlink: apps\/web\/instrumentation\.ts/
    );
  });

  it("orders its input by code unit, never by the builder's locale", () => {
    // `localeCompare()` follows LANG/LC_ALL and the runtime's ICU data. With the
    // adversarial names below it gave three different BUILD_IDs for byte-identical
    // content (en_US / tr_TR / da_DK). The digest must be an identity, so the
    // comparator has to be locale-free.
    const root = fixtureRoot();
    for (const name of ["I.js", "i.js", "ı.js", "z.js", "å.js", "B.js", "a.js"]) {
      write(root, path.posix.join("apps/web/lib", name), `export const name = ${JSON.stringify(name)};\n`);
    }
    const entryUrl = pathToFileURL(
      path.join(fileURLToPath(new URL("..", import.meta.url)), "scripts/build-image.mjs")
    ).href;
    const program = [
      `import { computeImageBuildInputDigest } from ${JSON.stringify(entryUrl)};`,
      `const digest = computeImageBuildInputDigest(${JSON.stringify(root)}, ${JSON.stringify(IMAGE_ENV)});`,
      `process.stdout.write(JSON.stringify({ digest, collation: "\\u0131".localeCompare("i") }));`
    ].join("\n");

    const observed = ["en_US.UTF-8", "tr_TR.UTF-8", "da_DK.UTF-8"].map((locale) =>
      JSON.parse(
        execFileSync(process.execPath, ["--input-type=module", "-e", program], {
          encoding: "utf8",
          env: { ...process.env, LANG: locale, LC_ALL: locale, LC_COLLATE: locale }
        })
      )
    );

    expect(new Set(observed.map((run) => run.digest)).size, JSON.stringify(observed)).toBe(1);
    expect(observed[0].digest).toBe(computeImageBuildInputDigest(root, IMAGE_ENV));
  });

  it("refuses a symlink nested inside a copied directory", () => {
    const root = fixtureRoot();
    symlinkSync(path.join(root, "apps/web/lib/index.js"), path.join(root, "apps/web/app/linked.js"));

    expect(() => computeImageBuildInputDigest(root, IMAGE_ENV)).toThrow(
      /image build input must not be a symlink: apps\/web\/app\/linked\.js/
    );
  });
});

describe("buildWebImage", () => {
  it("runs next build with the input digest and binds BUILD_ID to it", () => {
    const root = fixtureRoot();
    const digest = computeImageBuildInputDigest(root, IMAGE_ENV);
    const runner = recordingRunner(root);

    const result = buildWebImage({ root, env: IMAGE_ENV, runNextBuild: runner.runNextBuild });

    expect(runner.calls).toEqual([digest]);
    expect(result).toEqual({ ok: true, phase: "complete", digest });
    expect(readFileSync(path.join(root, "apps/web", WEB_BUILD_ID_ARTIFACT), "utf8").trim()).toBe(digest);
  });

  it("writes no build provenance, so the perf harness cannot certify an image build", () => {
    const root = fixtureRoot();
    const runner = recordingRunner(root);

    expect(buildWebImage({ root, env: IMAGE_ENV, runNextBuild: runner.runNextBuild }).ok).toBe(true);
    expect(existsSync(imageProvenanceArtifactPath(root))).toBe(false);
  });

  it("deletes a provenance file left behind by an earlier certified build", () => {
    const root = fixtureRoot();
    write(root, path.posix.join("apps/web", WEB_BUILD_PROVENANCE_ARTIFACT), '{"schemaVersion":"stale"}\n');
    const runner = recordingRunner(root);

    expect(buildWebImage({ root, env: IMAGE_ENV, runNextBuild: runner.runNextBuild }).ok).toBe(true);
    expect(existsSync(imageProvenanceArtifactPath(root))).toBe(false);
  });

  it("fails when a provenance file appears during the build", () => {
    const root = fixtureRoot();
    const digest = computeImageBuildInputDigest(root, IMAGE_ENV);
    const runNextBuild = (value: string) => {
      writeBuildId(root, value);
      write(root, path.posix.join("apps/web", WEB_BUILD_PROVENANCE_ARTIFACT), '{"schemaVersion":"smuggled"}\n');
      return 0;
    };

    expect(buildWebImage({ root, env: IMAGE_ENV, runNextBuild })).toEqual({
      ok: false,
      phase: "provenance-leak",
      digest,
      reason: "an image build must not produce build provenance"
    });
  });

  it("reports the next-build phase when the build command fails", () => {
    const root = fixtureRoot();
    const digest = computeImageBuildInputDigest(root, IMAGE_ENV);
    const runner = recordingRunner(root, { status: 1 });

    expect(buildWebImage({ root, env: IMAGE_ENV, runNextBuild: runner.runNextBuild })).toEqual({
      ok: false,
      phase: "next-build",
      digest
    });
  });

  it("names the command and the error code when the build never starts", () => {
    // The likeliest remaining real-`docker build` failure is `pnpm` missing from
    // PATH inside the stage. `spawnSync` reports that through `error` with a null
    // status, so a status-only check would print a bare "failed during next-build".
    const root = fixtureRoot();
    const digest = computeImageBuildInputDigest(root, IMAGE_ENV);
    const spawnError = Object.assign(new Error("spawn pnpm ENOENT"), { code: "ENOENT" });
    const runNextBuild = () => ({ status: 1, error: spawnError, command: "pnpm exec next build" });

    const result = buildWebImage({ root, env: IMAGE_ENV, runNextBuild });

    expect(result.ok).toBe(false);
    expect(result.phase).toBe("next-build-spawn");
    expect(result.digest).toBe(digest);
    expect(result.reason).toBe("pnpm exec next build could not be started (ENOENT): spawn pnpm ENOENT");
  });

  it("still accepts a runner that reports a plain exit status", () => {
    const root = fixtureRoot();
    const runner = recordingRunner(root);

    expect(buildWebImage({ root, env: IMAGE_ENV, runNextBuild: runner.runNextBuild }).ok).toBe(true);
  });

  it("accepts the warm BuildKit shape: an existing .next with a cache subtree", () => {
    // `--mount=type=cache,target=/app/apps/web/.next/cache` means every warm image
    // build starts with apps/web/.next already present, holding a cache/ subtree.
    // If the owned-directory check is ever tightened to "must be empty" or "must
    // not exist", production breaks under a fully green suite — the same blind
    // spot that caused this incident. This pins the accepted shape.
    const root = fixtureRoot();
    write(root, "apps/web/.next/cache/webpack/0.pack", "warm cache bytes\n");
    write(root, path.posix.join("apps/web", WEB_BUILD_PROVENANCE_ARTIFACT), '{"schemaVersion":"stale"}\n');
    const digestWithCache = computeImageBuildInputDigest(root, IMAGE_ENV);
    const runner = recordingRunner(root);

    const result = buildWebImage({ root, env: IMAGE_ENV, runNextBuild: runner.runNextBuild });

    expect(result.ok).toBe(true);
    expect(runner.calls).toEqual([digestWithCache]);
    expect(existsSync(imageProvenanceArtifactPath(root))).toBe(false);
    expect(readFileSync(path.join(root, "apps/web/.next/cache/webpack/0.pack"), "utf8")).toBe("warm cache bytes\n");
  });

  it("keeps the build cache out of the digest, so a warm build is not a different build", () => {
    const root = fixtureRoot();
    const cold = computeImageBuildInputDigest(root, IMAGE_ENV);
    write(root, "apps/web/.next/cache/webpack/0.pack", "warm cache bytes\n");

    expect(computeImageBuildInputDigest(root, IMAGE_ENV)).toBe(cold);
  });

  it("rejects an artifact whose BUILD_ID is not the input digest", () => {
    const root = fixtureRoot();
    const digest = computeImageBuildInputDigest(root, IMAGE_ENV);
    const runner = recordingRunner(root, { buildId: () => "f".repeat(64) });

    expect(buildWebImage({ root, env: IMAGE_ENV, runNextBuild: runner.runNextBuild })).toEqual({
      ok: false,
      phase: "build-id-mismatch",
      digest,
      buildId: "f".repeat(64)
    });
  });

  it("reports an unreadable BUILD_ID rather than claiming success", () => {
    const root = fixtureRoot();
    const result = buildWebImage({ root, env: IMAGE_ENV, runNextBuild: () => 0 });

    expect(result.ok).toBe(false);
    expect(result.phase).toBe("build-id-unreadable");
  });

  it("fails before running anything when an input is missing", () => {
    const root = fixtureRoot();
    rmSync(path.join(root, "packages/core/dist"), { recursive: true });
    const runner = recordingRunner(root);

    const result = buildWebImage({ root, env: IMAGE_ENV, runNextBuild: runner.runNextBuild });

    expect(runner.calls).toEqual([]);
    expect(result.ok).toBe(false);
    expect(result.phase).toBe("input-digest");
    expect(result.reason).toMatch(/image build input missing: packages\/core\/dist/);
  });

  it("refuses to treat a symlinked .next as its own build directory", () => {
    const root = fixtureRoot();
    const elsewhere = mkdtempSync(path.join(tmpdir(), "serai-web-image-next-"));
    roots.push(elsewhere);
    symlinkSync(elsewhere, path.join(root, "apps/web/.next"));
    const runner = recordingRunner(root);

    const result = buildWebImage({ root, env: IMAGE_ENV, runNextBuild: runner.runNextBuild });

    expect(runner.calls).toEqual([]);
    expect(result.phase).toBe("provenance-reset");
    expect(result.reason).toMatch(/apps\/web\/\.next must be an owned directory/);
  });
});

describe("compareCodeUnits", () => {
  it("orders by UTF-16 code unit, which is what makes the digest locale-free", () => {
    expect(["i.js", "I.js", "ı.js", "a.js", "B.js", "z.js", "å.js"].sort(compareCodeUnits)).toEqual([
      "B.js",
      "I.js",
      "a.js",
      "i.js",
      "z.js",
      "å.js",
      "ı.js"
    ]);
    expect(compareCodeUnits("a", "a")).toBe(0);
    expect(compareCodeUnits("B", "a")).toBe(-1);
    expect(compareCodeUnits("a", "B")).toBe(1);
  });
});

describe("runBuildCommand", () => {
  it("reports a command that never started, with its error code", () => {
    const outcome = runBuildCommand("serai-nonexistent-build-binary", ["--version"], tmpdir(), {
      PATH: process.env.PATH ?? ""
    });

    expect(outcome.status).toBe(1);
    expect(outcome.command).toBe("serai-nonexistent-build-binary --version");
    expect((outcome.error as NodeJS.ErrnoException | undefined)?.code).toBe("ENOENT");
  });

  it("reports the exit status of a command that did start", () => {
    const outcome = runBuildCommand(process.execPath, ["-e", "process.exit(3)"], tmpdir(), {
      PATH: process.env.PATH ?? ""
    });

    expect(outcome.error).toBeUndefined();
    expect(outcome.status).toBe(3);
  });
});

describe("image build artifact contract", () => {
  it("names the same provenance artifact the measurement harness owns", () => {
    expect(WEB_BUILD_PROVENANCE_ARTIFACT).toBe(observation.WEB_BUILD_PROVENANCE_PATH);
    expect(WEB_BUILD_ID_ARTIFACT).toBe(observation.WEB_BUILD_ID_PATH);
  });

  it("hashes the lockfile and the built core artifact, not core sources", () => {
    expect(WEB_IMAGE_BUILD_INPUT_PATHS).toContain("pnpm-lock.yaml");
    expect(WEB_IMAGE_BUILD_INPUT_PATHS).toContain("packages/core/dist");
    expect(WEB_IMAGE_BUILD_INPUT_PATHS).not.toContain("packages/core/src");
  });
});
