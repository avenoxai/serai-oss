import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildBudgetReport,
  defaultBudgetsKiB,
  measureBudgetReport,
  measureBudgets,
  parseArgs,
  resolveCodeVersion
} from "../scripts/check-build-budgets.mjs";

describe("build budget script", () => {
  const tempDirs: string[] = [];

  async function makeTempRoot(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function makeSharedAssetRoot(content = "x".repeat(1024), firstCopies = 2): Promise<string> {
    const root = await makeTempRoot("serai-web-budget-shared-");
    const buildDir = path.join(root, ".next");
    const asset = "static/chunks/shared.js";
    await mkdir(path.join(buildDir, "static/chunks"), { recursive: true });
    await writeFile(path.join(buildDir, asset), content);
    await writeFile(path.join(buildDir, "app-build-manifest.json"), JSON.stringify({
      pages: {
        "/first/page": Array.from({ length: firstCopies }, () => asset),
        "/second/page": [asset]
      }
    }));
    return root;
  }

  function runAssetMeasurementProbe(root: string, probe: string) {
    // Observe real Node compression and reads in a private child, without replacing
    // asset bytes or leaking builtin instrumentation into another Vitest file.
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs";
      import zlib from "node:zlib";
      import { createHash } from "node:crypto";
      import { syncBuiltinESMExports } from "node:module";
      import path from "node:path";
      const root = ${JSON.stringify(root)};
      const buildDir = path.join(root, ".next");
      const assetPath = path.join(buildDir, "static/chunks/shared.js");
      const realRead = fs.readFileSync;
      const realGzip = zlib.gzipSync;
      const realBrotli = zlib.brotliCompressSync;
      const counts = { reads: 0, gzip: 0, brotli: 0 };
      let afterAssetRead = () => {};
      fs.readFileSync = (...args) => {
        const content = realRead(...args);
        if (args[0] === assetPath) {
          counts.reads += 1;
          afterAssetRead(counts.reads);
        }
        return content;
      };
      zlib.gzipSync = (...args) => {
        counts.gzip += 1;
        return realGzip(...args);
      };
      zlib.brotliCompressSync = (...args) => {
        counts.brotli += 1;
        return realBrotli(...args);
      };
      syncBuiltinESMExports();
      const { measureBudgets, measureRoute } = await import(${JSON.stringify(new URL("../scripts/check-build-budgets.mjs", import.meta.url).href)});
      const options = { appRoot: root, budgets: { "/first/page": 1, "/second/page": 1 } };
      const expectedAsset = (text) => {
        const content = Buffer.from(text);
        return {
          path: "static/chunks/shared.js",
          bytes: content.length,
          gzipBytes: realGzip(content).length,
          brotliBytes: realBrotli(content).length,
          sha256: createHash("sha256").update(content).digest("hex"),
          invalidPath: false,
          missing: false
        };
      };
      ${probe}
    `], { encoding: "utf8" });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    return JSON.parse(child.stdout);
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("keeps the canonical Command Center home under budget", () => {
    expect(defaultBudgetsKiB["/app/command-center/page"]).toBeGreaterThan(0);
    expect(defaultBudgetsKiB["/app/layout"]).toBe(540);
  });

  it("measures route assets from app-build-manifest.json", async () => {
    const root = await makeTempRoot("serai-web-budget-");
    const buildDir = path.join(root, ".next");
    await mkdir(path.join(buildDir, "static/chunks"), { recursive: true });
    await writeFile(path.join(buildDir, "static/chunks/a.js"), "x".repeat(1024));
    await writeFile(path.join(buildDir, "static/chunks/b.js"), "x".repeat(512));
    await writeFile(
      path.join(buildDir, "app-build-manifest.json"),
      JSON.stringify({ pages: { "/app/layout": ["static/chunks/a.js", "static/chunks/b.js"] } })
    );

    const results = measureBudgets({ appRoot: root, manifest: undefined, budgets: { ...defaultBudgetsKiB, "/app/layout": 2 } });
    const result = results.find((item) => item.route === "/app/layout");
    expect(result).toBeDefined();
    if (!result) throw new Error("missing measured route");
    expect(result.route).toBe("/app/layout");
    expect(result.kib).toBe(1.5);
    expect(result.gzipBytes).toBeGreaterThan(0);
    expect(result.brotliBytes).toBeGreaterThan(0);
    expect(result.pass).toBe(true);
  });

  it("fails a route when measured size exceeds budget", async () => {
    const root = await makeTempRoot("serai-web-budget-");
    const buildDir = path.join(root, ".next");
    await mkdir(path.join(buildDir, "static/chunks"), { recursive: true });
    await writeFile(path.join(buildDir, "static/chunks/a.js"), "x".repeat(3072));
    await writeFile(
      path.join(buildDir, "app-build-manifest.json"),
      JSON.stringify({ pages: { "/app/documents/page": ["static/chunks/a.js"] } })
    );

    const results = measureBudgets({ appRoot: root, manifest: undefined, budgets: { ...defaultBudgetsKiB, "/app/documents/page": 2 } });
    const result = results.find((item) => item.route === "/app/documents/page");
    expect(result).toBeDefined();
    if (!result) throw new Error("missing measured route");
    expect(result.kib).toBe(3);
    expect(result.pass).toBe(false);
  });

  it("enumerates every App Router manifest route and reports raw/gzip/brotli/delta bytes", async () => {
    const root = await makeTempRoot("serai-web-budget-");
    const buildDir = path.join(root, ".next");
    await mkdir(path.join(buildDir, "static/chunks"), { recursive: true });
    await writeFile(path.join(buildDir, "static/chunks/a.js"), "x".repeat(1024));
    await writeFile(path.join(buildDir, "static/chunks/b.js"), "y".repeat(2048));
    await writeFile(
      path.join(buildDir, "app-build-manifest.json"),
      JSON.stringify({
        pages: {
          "/app/layout": ["static/chunks/a.js"],
          "/app/new-area/page": ["static/chunks/b.js"]
        }
      })
    );
    const baselinePath = path.join(root, "baseline.json");
    await writeFile(baselinePath, JSON.stringify({ results: [{ route: "/app/new-area/page", bytes: 1024 }] }));

    const results = measureBudgets({ appRoot: root, manifest: undefined, budgets: { "/app/layout": 2 }, baseline: baselinePath });
    expect(results.map((item) => item.route)).toEqual(["/app/layout", "/app/new-area/page"]);
    const newRoute = results.find((item) => item.route === "/app/new-area/page");
    expect(newRoute).toMatchObject({ bytes: 2048, deltaBytes: 1024, missing: false, pass: true });
    expect(newRoute?.gzipBytes).toBeGreaterThan(0);
    expect(newRoute?.brotliBytes).toBeGreaterThan(0);
  });

  it("allows per-run budget overrides", () => {
    const args = parseArgs(["--json", "--budget", "/app/graph/page=123"]);
    expect(args.json).toBe(true);
    expect(args.budgets["/app/graph/page"]).toBe(123);
  });

  it("does not allow a per-run override to raise the authoritative layout acceptance limit", () => {
    expect(() => parseArgs(["--budget", "/app/layout=541"])).toThrow(
      "Cannot raise /app/layout above the authoritative 540 KiB acceptance limit"
    );
  });

  it("rejects empty, negative, and non-finite budget maps", async () => {
    const root = await makeTempRoot("serai-web-budget-");
    const buildDir = path.join(root, ".next");
    await mkdir(buildDir, { recursive: true });
    await writeFile(path.join(buildDir, "app-build-manifest.json"), JSON.stringify({ pages: {} }));

    expect(() => measureBudgets({ appRoot: root, budgets: {} })).toThrow("non-empty route map");
    expect(() => measureBudgets({ appRoot: root, budgets: { "/app/layout": -1 } })).toThrow("finite and greater than zero");
    expect(() => measureBudgets({ appRoot: root, budgets: { "/app/layout": Number.NaN } })).toThrow("finite and greater than zero");
  });

  it("fails an empty manifest instead of returning an empty success", async () => {
    const root = await makeTempRoot("serai-web-budget-");
    const buildDir = path.join(root, ".next");
    await mkdir(buildDir, { recursive: true });
    await writeFile(path.join(buildDir, "app-build-manifest.json"), JSON.stringify({ pages: {} }));

    const empty = measureBudgetReport({
      appRoot: root,
      budgets: { "/app/layout": 540, "/app/documents/page": 700 }
    });
    expect(empty.ok).toBe(false);
    expect(empty.evidence).toMatchObject({
      status: "invalid",
      requiredRoutes: ["/app/documents/page", "/app/layout"],
      measuredRoutes: [],
      missingRoutes: ["/app/documents/page", "/app/layout"]
    });
    expect(empty.results).toEqual([
      expect.objectContaining({ route: "/app/documents/page", missing: true, pass: false }),
      expect.objectContaining({ route: "/app/layout", missing: true, pass: false })
    ]);
    expect(buildBudgetReport([]).ok).toBe(false);
  });

  it("fails when the manifest omits one required route even if another route is measured", async () => {
    const root = await makeTempRoot("serai-web-budget-");
    const buildDir = path.join(root, ".next");
    await mkdir(path.join(buildDir, "static/chunks"), { recursive: true });
    await writeFile(path.join(buildDir, "static/chunks/layout.js"), "x".repeat(1024));
    await writeFile(
      path.join(buildDir, "app-build-manifest.json"),
      JSON.stringify({ pages: { "/app/layout": ["static/chunks/layout.js"] } })
    );

    const report = measureBudgetReport({
      appRoot: root,
      budgets: { "/app/layout": 540, "/app/documents/page": 700 }
    });
    expect(report.ok).toBe(false);
    expect(report.evidence).toMatchObject({
      status: "invalid",
      measuredRoutes: ["/app/layout"],
      missingRoutes: ["/app/documents/page"]
    });
    expect(report.results.find((result: { route: string }) => result.route === "/app/documents/page")).toMatchObject({
      missing: true,
      failureReason: "route missing from app-build-manifest",
      pass: false
    });
  });

  it("fails when a required route has no assets or names a missing build asset", async () => {
    const root = await makeTempRoot("serai-web-budget-");
    const buildDir = path.join(root, ".next");
    await mkdir(buildDir, { recursive: true });
    await writeFile(
      path.join(buildDir, "app-build-manifest.json"),
      JSON.stringify({
        pages: {
          "/app/layout": [],
          "/app/documents/page": ["static/chunks/missing.js"]
        }
      })
    );

    const report = measureBudgetReport({
      appRoot: root,
      budgets: { "/app/layout": 540, "/app/documents/page": 700 }
    });
    expect(report.ok).toBe(false);
    expect(report.evidence.status).toBe("invalid");
    expect(report.results).toEqual([
      expect.objectContaining({ route: "/app/documents/page", missing: true, pass: false }),
      expect.objectContaining({ route: "/app/layout", missing: true, pass: false })
    ]);
  });

  it("does not read manifest-declared assets outside the local build directory", async () => {
    const root = await makeTempRoot("serai-web-budget-");
    const buildDir = path.join(root, ".next");
    await mkdir(buildDir, { recursive: true });
    await writeFile(path.join(root, "outside.js"), "this file must not be measured");
    await writeFile(
      path.join(buildDir, "app-build-manifest.json"),
      JSON.stringify({ pages: { "/app/layout": ["../outside.js"] } })
    );

    const report = measureBudgetReport({ appRoot: root, budgets: { "/app/layout": 540 } });
    expect(report.ok).toBe(false);
    expect(report.results[0]).toMatchObject({ bytes: 0, missing: true, pass: false });
    expect(report.results[0]?.assets[0]).toMatchObject({
      path: "../outside.js",
      bytes: 0,
      invalidPath: true,
      missing: true,
      sha256: null
    });
  });

  it("rejects a build-directory symlink that resolves to an outside file", async () => {
    const root = await makeTempRoot("serai-web-budget-");
    const buildDir = path.join(root, ".next");
    await mkdir(path.join(buildDir, "static/chunks"), { recursive: true });
    await writeFile(path.join(root, "outside.js"), "this linked file must not be measured");
    await symlink(path.join(root, "outside.js"), path.join(buildDir, "static/chunks/linked.js"));
    await writeFile(
      path.join(buildDir, "app-build-manifest.json"),
      JSON.stringify({ pages: { "/app/layout": ["static/chunks/linked.js"] } })
    );

    const report = measureBudgetReport({ appRoot: root, budgets: { "/app/layout": 540 } });
    expect(report.ok).toBe(false);
    expect(report.results[0]?.assets[0]).toMatchObject({
      path: "static/chunks/linked.js",
      bytes: 0,
      invalidPath: true,
      missing: true,
      sha256: null
    });
  });

  it("does not accept otherwise complete assets without a current Next build identity", async () => {
    const root = await makeTempRoot("serai-web-budget-");
    const buildDir = path.join(root, ".next");
    await mkdir(path.join(buildDir, "static/chunks"), { recursive: true });
    await writeFile(path.join(buildDir, "static/chunks/layout.js"), "x".repeat(1024));
    await writeFile(
      path.join(buildDir, "app-build-manifest.json"),
      JSON.stringify({ pages: { "/app/layout": ["static/chunks/layout.js"] } })
    );

    const report = measureBudgetReport({ appRoot: root, budgets: { "/app/layout": 540 } });
    expect(report.ok).toBe(false);
    expect(report.evidence).toMatchObject({ status: "invalid", buildId: null, buildIdSha256: null });
  });

  it("emits measured manifest and asset provenance for a complete build", async () => {
    const root = await makeTempRoot("serai-web-budget-");
    const buildDir = path.join(root, ".next");
    await mkdir(path.join(buildDir, "static/chunks"), { recursive: true });
    await writeFile(path.join(buildDir, "static/chunks/layout.js"), "x".repeat(1024));
    await writeFile(path.join(buildDir, "BUILD_ID"), "test-build-id");
    await writeFile(
      path.join(buildDir, "app-build-manifest.json"),
      JSON.stringify({ pages: { "/app/layout": ["static/chunks/layout.js"] } })
    );

    const report = measureBudgetReport(
      { appRoot: root, budgets: { "/app/layout": 540 } },
      {
        env: { ...process.env, SERAI_COMMIT: "measured-build" },
        generatedAt: "2026-09-12T00:00:00.000Z",
        verifyProvenance: () => ({
          ok: true,
          reasons: [],
          provenancePath: ".next/serai-build-provenance.v1.json",
          provenanceSha256: "a".repeat(64),
          harnessIdentity: "b".repeat(64),
          currentInput: { digest: "c".repeat(64), git: { head: "measured-build" } },
          currentOutput: { digest: "d".repeat(64) }
        })
      }
    );
    expect(report).toMatchObject({
      ok: true,
      codeVersion: "measured-build",
      evidence: {
        kind: "next-build-assets",
        status: "measured",
        buildIdPath: ".next/BUILD_ID",
        buildId: "test-build-id",
        appInputDigest: "c".repeat(64),
        appOutputDigest: "d".repeat(64),
        appGitHead: "measured-build",
        measurementHarnessIdentity: "b".repeat(64),
        manifestPath: ".next/app-build-manifest.json",
        requiredRoutes: ["/app/layout"],
        measuredRoutes: ["/app/layout"],
        missingRoutes: [],
        measuredAssetCount: 1
      }
    });
    expect(report.evidence.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(report.evidence.buildIdSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(report.results[0]).toMatchObject({ route: "/app/layout", bytes: 1024, missing: false, pass: true });
    expect(report.results[0]?.assets[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("stamps JSON reports with generatedAt and concrete codeVersion", () => {
    const env = { ...process.env, SERAI_COMMIT: "test-sha" };
    const report = buildBudgetReport(
      [{ route: "/app/layout", pass: true, kib: 1 }],
      {
        env,
        generatedAt: "2026-07-01T00:00:00.000Z"
      }
    );
    expect(report).toMatchObject({
      ok: true,
      generatedAt: "2026-07-01T00:00:00.000Z",
      codeVersion: "test-sha",
      results: [{ route: "/app/layout", pass: true, kib: 1 }]
    });
    expect(resolveCodeVersion(undefined, { ...process.env, SERAI_COMMIT: "test-sha-2" })).toBe("test-sha-2");
  });

  it("measures shared bytes once while retaining every read, row and route budget contribution", async () => {
    const root = await makeSharedAssetRoot();
    const measured = runAssetMeasurementProbe(root, `
      const rows = measureBudgets(options);
      const originalRows = structuredClone(rows);
      const distinctRows = rows[0].assets[0] !== rows[0].assets[1]
        && rows[0].assets[0] !== rows[1].assets[0];
      rows[0].assets[0].bytes = -1;
      rows[0].assets[0].sha256 = "consumer mutation";
      process.stdout.write(JSON.stringify({
        rows: originalRows, counts, distinctRows,
        untouchedAssets: [rows[0].assets[1], rows[1].assets[0]],
        expected: expectedAsset("x".repeat(1024))
      }));
    `);
    expect(measured.counts).toEqual({ reads: 3, gzip: 1, brotli: 1 });
    expect(measured.distinctRows).toBe(true);
    expect(measured.untouchedAssets).toEqual([measured.expected, measured.expected]);
    expect(measured.rows).toEqual([
      {
        route: "/first/page", budgetKiB: 1, bytes: 2048,
        gzipBytes: measured.expected.gzipBytes * 2,
        brotliBytes: measured.expected.brotliBytes * 2,
        deltaBytes: 0, kib: 2, assets: [measured.expected, measured.expected],
        missing: false, pass: false
      },
      {
        route: "/second/page", budgetKiB: 1, bytes: 1024,
        gzipBytes: measured.expected.gzipBytes,
        brotliBytes: measured.expected.brotliBytes,
        deltaBytes: 0, kib: 1, assets: [measured.expected],
        missing: false, pass: true
      }
    ]);
  });

  it("starts each budget pass fresh and observes later changed or deleted files", async () => {
    const root = await makeSharedAssetRoot();
    const measured = runAssetMeasurementProbe(root, `
      const first = measureBudgets(options);
      const afterFirst = { ...counts };
      first[0].assets[0].sha256 = "consumer mutation";
      const second = measureBudgets(options);
      const afterSecond = { ...counts };
      fs.writeFileSync(assetPath, "y".repeat(1024));
      const third = measureBudgets(options);
      const afterThird = { ...counts };
      fs.unlinkSync(assetPath);
      const fourth = measureBudgets(options);
      process.stdout.write(JSON.stringify({
        second, third, fourth,
        snapshots: [afterFirst, afterSecond, afterThird, { ...counts }],
        before: expectedAsset("x".repeat(1024)), after: expectedAsset("y".repeat(1024))
      }));
    `);
    expect(measured.snapshots).toEqual([
      { reads: 3, gzip: 1, brotli: 1 },
      { reads: 6, gzip: 2, brotli: 2 },
      { reads: 9, gzip: 3, brotli: 3 },
      { reads: 9, gzip: 3, brotli: 3 }
    ]);
    expect(measured.second[0].assets).toEqual([measured.before, measured.before]);
    expect(measured.second[1].assets).toEqual([measured.before]);
    expect(measured.third[0].assets).toEqual([measured.after, measured.after]);
    expect(measured.third[1].assets).toEqual([measured.after]);
    expect(measured.after.sha256).not.toBe(measured.before.sha256);
    for (const row of measured.fourth) {
      expect(row).toMatchObject({ bytes: 0, gzipBytes: 0, brotliBytes: 0, missing: true, pass: false });
      for (const asset of row.assets) {
        expect(asset).toMatchObject({ bytes: 0, gzipBytes: 0, brotliBytes: 0, sha256: null, missing: true, invalidPath: false });
      }
    }
  });

  it("keeps the standalone measureRoute API independent between calls", async () => {
    const root = await makeSharedAssetRoot();
    const measured = runAssetMeasurementProbe(root, `
      const manifest = JSON.parse(realRead(path.join(buildDir, "app-build-manifest.json"), "utf8"));
      const first = measureRoute(manifest, buildDir, "/first/page", 1);
      const afterFirst = { ...counts };
      const second = measureRoute(manifest, buildDir, "/first/page", 1);
      process.stdout.write(JSON.stringify({ first, second, afterFirst, counts }));
    `);
    expect(measured.afterFirst).toEqual({ reads: 2, gzip: 1, brotli: 1 });
    expect(measured.counts).toEqual({ reads: 4, gzip: 2, brotli: 2 });
    expect(measured.second).toEqual(measured.first);
    expect(measured.first).toMatchObject({ bytes: 2048, kib: 2, pass: false });
  });

  it.each(["replace", "delete", "retarget"] as const)("observes an asset %s between occurrences in one budget pass", async (change) => {
    const root = await makeSharedAssetRoot("x".repeat(1024), 1);
    const measured = runAssetMeasurementProbe(root, `
      const change = ${JSON.stringify(change)};
      const fixedTime = new Date("2026-01-01T00:00:00.000Z");
      fs.utimesSync(assetPath, fixedTime, fixedTime);
      const originalStat = fs.statSync(assetPath);
      let replacementMetadata;
      const outsidePath = path.join(root, "outside.js");
      fs.writeFileSync(outsidePath, "outside bytes must never be measured");
      afterAssetRead = (readCount) => {
        if (readCount !== 1) return;
        if (change === "replace") {
          fs.writeFileSync(assetPath, "y".repeat(1024));
          fs.utimesSync(assetPath, originalStat.atime, originalStat.mtime);
          const replacedStat = fs.statSync(assetPath);
          replacementMetadata = {
            beforeBytes: originalStat.size, afterBytes: replacedStat.size,
            beforeMtimeMs: originalStat.mtimeMs, afterMtimeMs: replacedStat.mtimeMs
          };
        } else {
          fs.unlinkSync(assetPath);
          if (change === "retarget") fs.symlinkSync(outsidePath, assetPath);
        }
      };
      const rows = measureBudgets(options);
      process.stdout.write(JSON.stringify({
        rows, counts, replacementMetadata,
        before: expectedAsset("x".repeat(1024)), after: expectedAsset("y".repeat(1024))
      }));
    `);
    expect(measured.rows[0].assets).toEqual([measured.before]);
    expect(measured.rows[0]).toMatchObject({ bytes: 1024, missing: false, pass: true });
    if (change === "replace") {
      expect(measured.replacementMetadata.beforeBytes).toBe(1024);
      expect(measured.replacementMetadata.afterBytes).toBe(1024);
      expect(measured.replacementMetadata.beforeMtimeMs).toBe(Date.UTC(2026, 0, 1));
      expect(measured.replacementMetadata.afterMtimeMs).toBe(measured.replacementMetadata.beforeMtimeMs);
      expect(measured.counts).toEqual({ reads: 2, gzip: 2, brotli: 2 });
      expect(measured.rows[1].assets).toEqual([measured.after]);
      expect(measured.rows[1]).toMatchObject({ bytes: 1024, missing: false, pass: true });
      expect(measured.after.sha256).not.toBe(measured.before.sha256);
    } else {
      expect(measured.counts).toEqual({ reads: 1, gzip: 1, brotli: 1 });
      expect(measured.rows[1]).toMatchObject({ bytes: 0, gzipBytes: 0, brotliBytes: 0, missing: true, pass: false });
      expect(measured.rows[1].assets).toEqual([{
        path: "static/chunks/shared.js", bytes: 0, gzipBytes: 0, brotliBytes: 0,
        sha256: null, missing: true, invalidPath: change === "retarget"
      }]);
    }
  });

  it("retains compression and hash evidence for a real empty shared asset", async () => {
    const root = await makeSharedAssetRoot("");
    const measured = runAssetMeasurementProbe(root, `
      const rows = measureBudgets(options);
      process.stdout.write(JSON.stringify({ rows, counts, expected: expectedAsset("") }));
    `);
    expect(measured.counts).toEqual({ reads: 3, gzip: 1, brotli: 1 });
    expect(measured.expected).toMatchObject({ bytes: 0, missing: false, invalidPath: false });
    expect(measured.expected.gzipBytes).toBeGreaterThan(0);
    expect(measured.expected.brotliBytes).toBeGreaterThan(0);
    expect(measured.expected.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(measured.rows[0].assets).toEqual([measured.expected, measured.expected]);
    expect(measured.rows[1].assets).toEqual([measured.expected]);
    expect(measured.rows.map((row: { pass: boolean }) => row.pass)).toEqual([true, true]);
  });
});
