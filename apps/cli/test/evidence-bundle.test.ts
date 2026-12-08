import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { L2RunReport } from "@serai/bench";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assembleEvidenceBundle,
  EVIDENCE_BUNDLE_FILE,
  L2_CONFIRMATION_REPORT_FILE
} from "../src/bench/evidence-bundle.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function cycleDir(): string {
  const root = mkdtempSync(join(tmpdir(), "serai-evidence-bundle-test-"));
  roots.push(root);
  return root;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function promotionReport(batteryVersion: "battery-v10" | "battery-v1", approvalId?: string): L2RunReport {
  return {
    runId: `run-${batteryVersion}`,
    batteryVersion,
    codeVersion: "code-v1",
    promotion: { eligible: true, reasons: [] },
    promotionActuator: {
      mode: "bounded-proposal",
      boundedProposerImplemented: true,
      activationRequiresApproval: true,
      status: approvalId ? "pending-approval" : "eligible-for-proposal",
      reason: approvalId ? "pending" : "eligible",
      ...(approvalId ? {
        proposal: {
          workspaceId: "ws-incumbent",
          revisionId: "revision-1",
          approvalId
        }
      } : {})
    }
  } as unknown as L2RunReport;
}

function writePassingArtifacts(root: string): void {
  const identity = { cycleId: "cycle-1", manifestHash: "manifest-1", codeVersion: "code-v1", verdict: "pass" };
  writeJson(join(root, "l0-comparator.json"), { ...identity, kind: "l0-comparator" });
  writeJson(join(root, "l1-comparator.json"), { ...identity, kind: "l1-comparator" });
  writeJson(join(root, "frame-preflight.json"), { ...identity, kind: "frame-preflight" });
  writeJson(join(root, "l2-report.json"), { ...identity, report: promotionReport("battery-v10") });
}

function expectedArtifactSha256(root: string, confirmation = false) {
  const digest = (file: string) => createHash("sha256").update(readFileSync(join(root, file))).digest("hex");
  return {
    l0Comparator: digest("l0-comparator.json"),
    l1Comparator: digest("l1-comparator.json"),
    framePreflight: digest("frame-preflight.json"),
    l2V10Report: digest("l2-report.json"),
    ...(confirmation ? { l2V1Confirmation: digest(L2_CONFIRMATION_REPORT_FILE) } : {})
  };
}

function store(): InMemoryHubStore {
  return new InMemoryHubStore(createDemoDataset());
}

const STAGED_IDENTITY = { expectedManifestHash: "manifest-1", expectedCodeVersion: "code-v1" };

describe("assembleEvidenceBundle", () => {
  it("hashes every passing artifact and invokes the incumbent proposer exactly once", async () => {
    const root = cycleDir();
    writePassingArtifacts(root);
    const proposed = promotionReport("battery-v10", "approval-1");
    const proposePromotion = vi.fn(async () => proposed);

    const bundle = await assembleEvidenceBundle(
      {
        cycleDir: root,
        cycleId: "cycle-1",
        ...STAGED_IDENTITY,
        store: store(),
        expectedArtifactSha256: expectedArtifactSha256(root)
      },
      { proposePromotion }
    );

    expect(proposePromotion).toHaveBeenCalledTimes(1);
    expect(bundle).toMatchObject({
      status: "verified",
      verdict: "pass",
      manifestHash: "manifest-1",
      codeVersion: "code-v1",
      heldOutL0: "unavailable",
      proposal: {
        called: true,
        status: "pending-approval",
        workspaceId: "ws-incumbent",
        approvalId: "approval-1"
      }
    });
    expect(Object.keys(bundle.artifacts)).toEqual([
      "l0Comparator",
      "l1Comparator",
      "framePreflight",
      "l2V10Report"
    ]);
    for (const artifact of Object.values(bundle.artifacts)) {
      expect(artifact).toMatchObject({ verdict: "pass" });
      expect(artifact!.sha256).toMatch(/^[a-f0-9]{64}$/);
      const expected = createHash("sha256").update(readFileSync(join(root, artifact!.path))).digest("hex");
      expect(artifact!.sha256).toBe(expected);
    }
    expect(JSON.parse(readFileSync(join(root, EVIDENCE_BUNDLE_FILE), "utf8"))).toEqual(bundle);
    expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("replaces a previous bundle whole, through a staging name no other writer of this process id can share", async () => {
    const root = cycleDir();
    const bundlePath = join(root, EVIDENCE_BUNDLE_FILE);
    // The name the bundle used to stage under: one per process id, reopened by whoever shared it.
    const pidOnlyStaging = `${bundlePath}.${process.pid}.tmp`;
    writeFileSync(pidOnlyStaging, "another writer's staging bytes", "utf8");

    // First a blocked bundle (no artifacts yet), then the passing one over it.
    const blocked = await assembleEvidenceBundle(
      { cycleDir: root, cycleId: "cycle-1", ...STAGED_IDENTITY, store: store() },
      { proposePromotion: vi.fn(async () => promotionReport("battery-v10")) }
    );
    expect(blocked.status).toBe("blocked");
    expect(JSON.parse(readFileSync(bundlePath, "utf8"))).toEqual(blocked);

    writePassingArtifacts(root);
    const verified = await assembleEvidenceBundle(
      {
        cycleDir: root,
        cycleId: "cycle-1",
        ...STAGED_IDENTITY,
        store: store(),
        expectedArtifactSha256: expectedArtifactSha256(root)
      },
      { proposePromotion: vi.fn(async () => promotionReport("battery-v10", "approval-1")) }
    );
    expect(verified.status).toBe("verified");
    expect(JSON.parse(readFileSync(bundlePath, "utf8"))).toEqual(verified);

    expect(readFileSync(pidOnlyStaging, "utf8")).toBe("another writer's staging bytes");
    expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([`${EVIDENCE_BUNDLE_FILE}.${process.pid}.tmp`]);
  });

  it("blocks missing artifacts without calling the proposer", async () => {
    const root = cycleDir();
    writePassingArtifacts(root);
    const expectedHashes = expectedArtifactSha256(root);
    rmSync(join(root, "l1-comparator.json"));
    const proposePromotion = vi.fn(async (_store, report: L2RunReport) => report);

    const bundle = await assembleEvidenceBundle(
      { cycleDir: root, cycleId: "cycle-1", ...STAGED_IDENTITY, store: store(), expectedArtifactSha256: expectedHashes },
      { proposePromotion }
    );

    expect(proposePromotion).not.toHaveBeenCalled();
    expect(bundle.status).toBe("blocked");
    expect(bundle.reasons).toContain("l1Comparator: missing artifact l1-comparator.json");
  });

  it("blocks non-passing verdicts and mixed manifest or code identity", async () => {
    const root = cycleDir();
    writePassingArtifacts(root);
    writeJson(join(root, "l0-comparator.json"), {
      cycleId: "cycle-1",
      manifestHash: "manifest-other",
      codeVersion: "code-v1",
      verdict: "fail"
    });
    writeJson(join(root, "frame-preflight.json"), {
      cycleId: "cycle-1",
      manifestHash: "manifest-1",
      codeVersion: "code-other",
      verdict: "pass"
    });
    const proposePromotion = vi.fn(async (_store, report: L2RunReport) => report);

    const bundle = await assembleEvidenceBundle(
      {
        cycleDir: root,
        cycleId: "cycle-1",
        ...STAGED_IDENTITY,
        store: store(),
        expectedArtifactSha256: expectedArtifactSha256(root)
      },
      { proposePromotion }
    );

    expect(proposePromotion).not.toHaveBeenCalled();
    expect(bundle.reasons).toEqual(expect.arrayContaining([
      "l0Comparator: verdict is fail, not pass",
      "artifact manifestHash mismatch: manifest-other, manifest-1",
      "artifact codeVersion mismatch: code-v1, code-other"
    ]));
    expect(bundle.manifestHash).toBeNull();
    expect(bundle.codeVersion).toBeNull();
  });

  it("binds every artifact to the requested cycle and staged identity", async () => {
    const root = cycleDir();
    writePassingArtifacts(root);
    for (const file of ["l0-comparator.json", "l1-comparator.json", "frame-preflight.json", "l2-report.json"]) {
      const path = join(root, file);
      const artifact = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      writeJson(path, { ...artifact, cycleId: "cycle-other" });
    }
    const proposePromotion = vi.fn(async (_store, report: L2RunReport) => report);

    const bundle = await assembleEvidenceBundle(
      {
        cycleDir: root,
        cycleId: "cycle-1",
        expectedManifestHash: "manifest-staged",
        expectedCodeVersion: "code-staged",
        store: store(),
        expectedArtifactSha256: expectedArtifactSha256(root)
      },
      { proposePromotion }
    );

    expect(bundle.status).toBe("blocked");
    expect(bundle.reasons).toEqual(expect.arrayContaining([
      "l0Comparator: cycleId is cycle-other; expected cycle-1",
      "artifact manifestHash does not match staged manifestHash manifest-staged",
      "artifact codeVersion does not match staged codeVersion code-staged"
    ]));
    expect(proposePromotion).not.toHaveBeenCalled();
  });

  it("accepts canonical comparator artifacts that do not carry codeVersion", async () => {
    const root = cycleDir();
    writePassingArtifacts(root);
    for (const file of ["l0-comparator.json", "l1-comparator.json"]) {
      const path = join(root, file);
      const artifact = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      delete artifact.codeVersion;
      writeJson(path, artifact);
    }
    const proposePromotion = vi.fn(async (_store, report: L2RunReport) => report);

    const bundle = await assembleEvidenceBundle(
      {
        cycleDir: root,
        cycleId: "cycle-1",
        expectedManifestHash: "manifest-1",
        expectedCodeVersion: "code-v1",
        store: store(),
        expectedArtifactSha256: expectedArtifactSha256(root)
      },
      { proposePromotion }
    );

    expect(bundle.status).toBe("verified");
    expect(bundle.codeVersion).toBe("code-v1");
    expect(proposePromotion).toHaveBeenCalledTimes(1);
  });

  it("requires and prefers the optional battery-v1 confirmation when the cycle declares one", async () => {
    const root = cycleDir();
    writePassingArtifacts(root);
    const proposePromotion = vi.fn(async (_store, report: L2RunReport) => ({
      ...report,
      promotionActuator: {
        ...report.promotionActuator,
        status: "pending-approval" as const,
        reason: "pending",
        proposal: {
          workspaceId: "ws-incumbent",
          revisionId: "revision-v1",
          approvalId: "approval-v1"
        }
      }
    }));

    const missing = await assembleEvidenceBundle(
      {
        cycleDir: root,
        cycleId: "cycle-1",
        ...STAGED_IDENTITY,
        store: store(),
        expectedArtifactSha256: expectedArtifactSha256(root),
        confirmationReportPath: L2_CONFIRMATION_REPORT_FILE
      },
      { proposePromotion }
    );
    expect(missing.status).toBe("blocked");
    expect(proposePromotion).not.toHaveBeenCalled();

    writeJson(join(root, L2_CONFIRMATION_REPORT_FILE), {
      cycleId: "cycle-1",
      manifestHash: "manifest-1",
      codeVersion: "code-v1",
      verdict: "pass",
      report: promotionReport("battery-v1")
    });
    const verified = await assembleEvidenceBundle(
      {
        cycleDir: root,
        cycleId: "cycle-1",
        ...STAGED_IDENTITY,
        store: store(),
        expectedArtifactSha256: expectedArtifactSha256(root, true),
        confirmationReportPath: L2_CONFIRMATION_REPORT_FILE
      },
      { proposePromotion }
    );

    expect(verified.status).toBe("verified");
    expect(verified.artifacts.l2V1Confirmation?.path).toBe(L2_CONFIRMATION_REPORT_FILE);
    expect(proposePromotion).toHaveBeenCalledTimes(1);
    expect(proposePromotion.mock.calls[0]![1].batteryVersion).toBe("battery-v1");
  });

  it("persists a blocked bundle when the proposal seam throws", async () => {
    const root = cycleDir();
    writePassingArtifacts(root);

    const bundle = await assembleEvidenceBundle(
      {
        cycleDir: root,
        cycleId: "cycle-1",
        ...STAGED_IDENTITY,
        store: store(),
        expectedArtifactSha256: expectedArtifactSha256(root)
      },
      { proposePromotion: async () => { throw new Error("proposal store unavailable"); } }
    );

    expect(bundle).toMatchObject({
      status: "blocked",
      proposal: { called: true, status: "failed", reason: "proposal store unavailable" }
    });
    expect(bundle.reasons).toContain("proposal failed: proposal store unavailable");
  });

  it("blocks pass-preserving artifact edits against the trusted phase hash", async () => {
    const root = cycleDir();
    writePassingArtifacts(root);
    const expectedHashes = expectedArtifactSha256(root);
    writeJson(join(root, "l0-comparator.json"), {
      cycleId: "cycle-1",
      manifestHash: "manifest-1",
      codeVersion: "code-v1",
      verdict: "pass",
      tamperedAfterPhase: true
    });
    const proposePromotion = vi.fn(async (_store, report: L2RunReport) => report);

    const bundle = await assembleEvidenceBundle(
      { cycleDir: root, cycleId: "cycle-1", ...STAGED_IDENTITY, store: store(), expectedArtifactSha256: expectedHashes },
      { proposePromotion }
    );

    expect(bundle.status).toBe("blocked");
    expect(bundle.reasons).toContainEqual(expect.stringMatching(/^l0Comparator: sha256 mismatch/));
    expect(proposePromotion).not.toHaveBeenCalled();
  });

  it("blocks wrapper identity that disagrees with the nested L2 report", async () => {
    const root = cycleDir();
    writePassingArtifacts(root);
    writeJson(join(root, "l2-report.json"), {
      cycleId: "cycle-1",
      manifestHash: "manifest-1",
      codeVersion: "code-v1",
      verdict: "pass",
      batteryVersion: "battery-v10",
      report: {
        ...promotionReport("battery-v1"),
        codeVersion: "code-other"
      }
    });
    const proposePromotion = vi.fn(async (_store, report: L2RunReport) => report);

    const bundle = await assembleEvidenceBundle(
      {
        cycleDir: root,
        cycleId: "cycle-1",
        ...STAGED_IDENTITY,
        store: store(),
        expectedArtifactSha256: expectedArtifactSha256(root)
      },
      { proposePromotion }
    );

    expect(bundle.status).toBe("blocked");
    expect(bundle.reasons).toEqual(expect.arrayContaining([
      "l2V10Report: wrapper codeVersion code-v1 does not match report codeVersion code-other",
      "l2V10Report: wrapper batteryVersion battery-v10 does not match report batteryVersion battery-v1"
    ]));
    expect(proposePromotion).not.toHaveBeenCalled();
  });
});
