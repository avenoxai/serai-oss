import { createHash } from "node:crypto";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  REQUIRED_WEB_BUDGETS_KIB,
  verifyWebBudgetReport,
  type WebBuildProvenanceVerification
} from "../../../src/system-eval/perf/web-build-evidence.js";

const HEAD = "a".repeat(40);

function fixture() {
  const routes = Object.keys(REQUIRED_WEB_BUDGETS_KIB).sort();
  const files = new Map<string, Buffer>();
  const pages: Record<string, string[]> = {};
  const results = routes.map((route, index) => {
    const assetPath = `static/chunks/${index}.js`;
    const content = Buffer.alloc(route === "/app/layout" ? 480 * 1024 : 1024, index + 1);
    files.set(assetPath, content);
    pages[route] = [assetPath];
    const gzipBytes = gzipSync(content).length;
    const brotliBytes = brotliCompressSync(content).length;
    return {
      route,
      budgetKiB: REQUIRED_WEB_BUDGETS_KIB[route as keyof typeof REQUIRED_WEB_BUDGETS_KIB],
      bytes: content.length,
      gzipBytes,
      brotliBytes,
      kib: content.length / 1024,
      missing: false,
      pass: true,
      assets: [{
        path: assetPath,
        bytes: content.length,
        gzipBytes,
        brotliBytes,
        missing: false,
        invalidPath: false,
        sha256: createHash("sha256").update(content).digest("hex")
      }]
    };
  });
  const inputDigest = "b".repeat(64);
  const outputDigest = "c".repeat(64);
  const provenanceSha256 = "d".repeat(64);
  const harnessIdentity = "e".repeat(64);
  const buildIdBytes = Buffer.from(inputDigest);
  const manifestBytes = Buffer.from(JSON.stringify({ pages }));
  const report = {
    ok: true,
    codeVersion: HEAD,
    evidence: {
      kind: "next-build-assets",
      status: "measured",
      artifactRoot: ".next",
      buildIdPath: ".next/BUILD_ID",
      buildId: inputDigest,
      buildIdSha256: createHash("sha256").update(buildIdBytes).digest("hex"),
      provenancePath: ".next/serai-build-provenance.v1.json",
      provenanceSha256,
      appInputDigest: inputDigest,
      appOutputDigest: outputDigest,
      appGitHead: HEAD,
      measurementHarnessIdentity: harnessIdentity,
      manifestPath: ".next/app-build-manifest.json",
      manifestSha256: createHash("sha256").update(manifestBytes).digest("hex"),
      requiredRoutes: routes,
      measuredRoutes: routes,
      missingRoutes: [],
      measuredAssetCount: routes.length
    },
    results
  };
  const provenance: WebBuildProvenanceVerification = {
    ok: true,
    reasons: [],
    provenancePath: ".next/serai-build-provenance.v1.json",
    provenanceSha256,
    harnessIdentity,
    currentInput: { digest: inputDigest, git: { head: HEAD, dirty: false, dirtyDigest: "f".repeat(64) } },
    currentOutput: {
      digest: outputDigest,
      buildId: inputDigest,
      buildIdSha256: createHash("sha256").update(buildIdBytes).digest("hex"),
      manifestSha256: createHash("sha256").update(manifestBytes).digest("hex"),
      assetCount: routes.length,
      assetBytes: results.reduce((sum, row) => sum + row.bytes, 0)
    }
  };
  return {
    report,
    deps: {
      reportSha256: createHash("sha256").update(JSON.stringify(report)).digest("hex"),
      verifyProvenance: () => provenance,
      readArtifact: (artifactPath: string) => {
        const normalized = artifactPath.replaceAll("\\", "/");
        if (normalized.endsWith("/.next/BUILD_ID")) return buildIdBytes;
        if (normalized.endsWith("/.next/app-build-manifest.json")) return manifestBytes;
        const marker = "/.next/";
        const relative = normalized.slice(normalized.lastIndexOf(marker) + marker.length);
        const content = files.get(relative);
        if (!content) throw new Error(`missing ${relative}`);
        return content;
      }
    }
  };
}

describe("verified web build evidence", () => {
  it("returns the measured axis only after current app and harness identities verify", () => {
    const current = fixture();
    const result = verifyWebBudgetReport(current.report, "/repo", current.deps);
    expect(result).toMatchObject({ value: 480, warnings: [] });
    expect(result.evidence).toMatchObject({
      status: "verified",
      appInputDigest: "b".repeat(64),
      appOutputDigest: "c".repeat(64),
      appGitHead: HEAD,
      measurementHarnessIdentity: "e".repeat(64),
      reportSha256: createHash("sha256").update(JSON.stringify(current.report)).digest("hex")
    });
  });

  it("withholds verified evidence when the exact raw report digest is unavailable", () => {
    const current = fixture();
    const { reportSha256: _reportSha256, ...withoutRawIdentity } = current.deps;
    const result = verifyWebBudgetReport(current.report, "/repo", withoutRawIdentity);
    expect(result.value).toBeUndefined();
    expect(result.evidence).toBeUndefined();
    expect(result.warnings).toContain("webBudget verified evidence is missing a concrete harness, provenance, or raw report digest");
  });

  it("withholds the axis when producer provenance is missing or current inputs changed", () => {
    const current = fixture();
    const missing = verifyWebBudgetReport(current.report, "/repo", {
      ...current.deps,
      verifyProvenance: () => ({ ok: false, reasons: ["build provenance unavailable"] })
    });
    expect(missing.value).toBeUndefined();
    expect(missing.warnings).toContain("webBudget build provenance invalid: build provenance unavailable");

    const changed = verifyWebBudgetReport(current.report, "/repo", {
      ...current.deps,
      verifyProvenance: () => ({
        ...current.deps.verifyProvenance(),
        currentInput: {
          digest: "9".repeat(64),
          git: { head: HEAD, dirty: false, dirtyDigest: "f".repeat(64) }
        }
      })
    });
    expect(changed.value).toBeUndefined();
    expect(changed.warnings).toEqual(expect.arrayContaining([
      "webBudget report identity does not match the recomputed current app build and measurement harness",
      "webBudget report build identity is not bound to current source/dependency inputs"
    ]));
  });
});
