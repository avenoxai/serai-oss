import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

import type { L2RunReport } from "@serai/bench";
import type { HubStore } from "@serai/core";
import { writeFileDurably } from "../durable-file.js";
import { proposeEligibleL2Promotion } from "../handlers/bench.js";

export const EVIDENCE_BUNDLE_FILE = "evidence-bundle.json";
export const L2_CONFIRMATION_REPORT_FILE = "l2-confirmation-report.json";

const REQUIRED_ARTIFACTS = [
  { key: "l0Comparator", file: "l0-comparator.json" },
  { key: "l1Comparator", file: "l1-comparator.json" },
  { key: "framePreflight", file: "frame-preflight.json" },
  { key: "l2V10Report", file: "l2-report.json", batteryVersion: "battery-v10" }
] as const;

export type EvidenceArtifactKey = typeof REQUIRED_ARTIFACTS[number]["key"] | "l2V1Confirmation";

export interface EvidenceBundleArtifact {
  path: string;
  sha256: string;
  verdict: string;
}

export interface EvidenceBundle {
  schemaVersion: 1;
  cycleId: string;
  status: "verified" | "blocked";
  verdict: "pass" | "blocked";
  manifestHash: string | null;
  codeVersion: string | null;
  heldOutL0: "unavailable";
  artifacts: Partial<Record<EvidenceArtifactKey, EvidenceBundleArtifact>>;
  reasons: string[];
  proposal: {
    called: boolean;
    status: "not-called" | L2RunReport["promotionActuator"]["status"] | "failed";
    workspaceId?: string;
    approvalId?: string;
    revisionId?: string;
    reason?: string;
  };
}

export interface AssembleEvidenceBundleInput {
  cycleDir: string;
  cycleId: string;
  /** Identity returned by bench-stage-candidate for this cycle. */
  expectedManifestHash: string;
  expectedCodeVersion: string;
  store: HubStore;
  /** Phase-ledger hashes captured when each fixed artifact was completed. */
  expectedArtifactSha256?: Partial<Record<EvidenceArtifactKey, string>>;
  /** Set only when the cycle actually ran the conditional battery-v1 confirmation. */
  confirmationReportPath?: string;
}

export interface EvidenceBundleDependencies {
  proposePromotion?: (store: HubStore, report: L2RunReport) => Promise<L2RunReport>;
}

interface LoadedArtifact {
  key: EvidenceArtifactKey;
  path: string;
  sha256: string;
  cycleId?: string;
  verdict?: string;
  manifestHash?: string;
  codeVersion?: string;
  batteryVersion?: string;
  proposalReport?: L2RunReport;
}

function sha256Bytes(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function nestedArtifactPayload(payload: Record<string, unknown>): Record<string, unknown> {
  return record(payload.report) ?? payload;
}

function normalizedArtifactPath(cycleDir: string, path: string): string {
  const absoluteCycleDir = resolve(cycleDir);
  const absolutePath = resolve(path);
  const local = relative(absoluteCycleDir, absolutePath);
  if (local === "" || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) {
    throw new Error(`Evidence artifact must be a file inside the cycle directory: ${path}`);
  }
  return local.split(sep).join("/");
}

function loadArtifact(
  cycleDir: string,
  key: EvidenceArtifactKey,
  path: string,
  reasons: string[]
): LoadedArtifact | undefined {
  if (!existsSync(path)) {
    reasons.push(`${key}: missing artifact ${basename(path)}`);
    return undefined;
  }

  let content: Buffer;
  let payload: Record<string, unknown>;
  try {
    content = readFileSync(path);
    const parsed = JSON.parse(content.toString("utf8")) as unknown;
    const parsedRecord = record(parsed);
    if (!parsedRecord) throw new Error("root must be a JSON object");
    payload = parsedRecord;
  } catch (error) {
    reasons.push(`${key}: unreadable artifact (${error instanceof Error ? error.message : String(error)})`);
    return undefined;
  }

  const nested = nestedArtifactPayload(payload);
  const wrapperVerdict = nonEmptyString(payload.verdict);
  const reportVerdict = nonEmptyString(nested.verdict);
  const wrapperCycleId = nonEmptyString(payload.cycleId);
  const reportCycleId = nonEmptyString(nested.cycleId);
  const wrapperManifestHash = nonEmptyString(payload.manifestHash);
  const reportManifestHash = nonEmptyString(nested.manifestHash);
  const wrapperCodeVersion = nonEmptyString(payload.codeVersion);
  const reportCodeVersion = nonEmptyString(nested.codeVersion);
  const wrapperBatteryVersion = nonEmptyString(payload.batteryVersion);
  const reportBatteryVersion = nonEmptyString(nested.batteryVersion);
  if (nested !== payload) {
    for (const [field, wrapperValue, reportValue] of [
      ["verdict", wrapperVerdict, reportVerdict],
      ["cycleId", wrapperCycleId, reportCycleId],
      ["manifestHash", wrapperManifestHash, reportManifestHash],
      ["codeVersion", wrapperCodeVersion, reportCodeVersion],
      ["batteryVersion", wrapperBatteryVersion, reportBatteryVersion]
    ] as const) {
      if (wrapperValue && reportValue && wrapperValue !== reportValue) {
        reasons.push(`${key}: wrapper ${field} ${wrapperValue} does not match report ${field} ${reportValue}`);
      }
    }
  }
  return {
    key,
    path: normalizedArtifactPath(cycleDir, path),
    sha256: sha256Bytes(content),
    cycleId: reportCycleId ?? wrapperCycleId,
    verdict: reportVerdict ?? wrapperVerdict,
    manifestHash: reportManifestHash ?? wrapperManifestHash,
    codeVersion: reportCodeVersion ?? wrapperCodeVersion,
    batteryVersion: reportBatteryVersion ?? wrapperBatteryVersion,
    proposalReport: key === "l2V10Report" || key === "l2V1Confirmation"
      ? nested as unknown as L2RunReport
      : undefined
  };
}

/**
 * Publish the bundle. It is the record a promotion proposal is judged on and it cannot be
 * rebuilt once the cycle's artifacts move on, so it is flushed before it replaces the previous
 * bundle: a reader sees the old bundle or the whole new one, never a file cut short.
 */
function writeBundleAtomically(path: string, bundle: EvidenceBundle): void {
  const content = `${JSON.stringify(bundle, null, 2)}\n`;
  if (existsSync(path) && readFileSync(path, "utf8") === content) return;
  writeFileDurably(path, content, { mode: 0o644 });
}

function distinct(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

function inspectArtifacts(input: AssembleEvidenceBundleInput): {
  artifacts: LoadedArtifact[];
  reasons: string[];
  manifestHash: string | null;
  codeVersion: string | null;
  proposalReport?: L2RunReport;
} {
  const cycleDir = resolve(input.cycleDir);
  const reasons: string[] = [];
  const artifacts = REQUIRED_ARTIFACTS.flatMap((spec) => {
    const artifact = loadArtifact(cycleDir, spec.key, resolve(cycleDir, spec.file), reasons);
    const expectedBattery = "batteryVersion" in spec ? spec.batteryVersion : undefined;
    if (artifact && expectedBattery && artifact.batteryVersion !== expectedBattery) {
      reasons.push(`${spec.key}: batteryVersion is ${artifact.batteryVersion ?? "missing"}; expected ${expectedBattery}`);
    }
    return artifact ? [artifact] : [];
  });

  const defaultConfirmationPath = resolve(cycleDir, L2_CONFIRMATION_REPORT_FILE);
  const confirmationReportPath = input.confirmationReportPath
    ? resolve(cycleDir, input.confirmationReportPath)
    : input.expectedArtifactSha256?.l2V1Confirmation || existsSync(defaultConfirmationPath)
      ? defaultConfirmationPath
      : undefined;
  if (confirmationReportPath) {
    const path = confirmationReportPath;
    const artifact = loadArtifact(cycleDir, "l2V1Confirmation", path, reasons);
    if (artifact) {
      artifacts.push(artifact);
      if (artifact.batteryVersion !== "battery-v1") {
        reasons.push(`l2V1Confirmation: batteryVersion is ${artifact.batteryVersion ?? "missing"}; expected battery-v1`);
      }
    }
  }

  for (const artifact of artifacts) {
    const expectedSha256 = input.expectedArtifactSha256?.[artifact.key];
    if (!expectedSha256) reasons.push(`${artifact.key}: trusted phase sha256 is missing`);
    else if (artifact.sha256 !== expectedSha256) {
      reasons.push(`${artifact.key}: sha256 mismatch (expected ${expectedSha256}, got ${artifact.sha256})`);
    }
    if (!artifact.verdict) reasons.push(`${artifact.key}: verdict is missing`);
    else if (artifact.verdict !== "pass") reasons.push(`${artifact.key}: verdict is ${artifact.verdict}, not pass`);
    if (!artifact.cycleId) reasons.push(`${artifact.key}: cycleId is missing`);
    else if (artifact.cycleId !== input.cycleId) {
      reasons.push(`${artifact.key}: cycleId is ${artifact.cycleId}; expected ${input.cycleId}`);
    }
    if (!artifact.manifestHash) reasons.push(`${artifact.key}: manifestHash is missing`);
  }

  const manifestHashes = distinct(artifacts.map((artifact) => artifact.manifestHash));
  const codeVersions = distinct(artifacts.map((artifact) => artifact.codeVersion));
  if (manifestHashes.length > 1) {
    reasons.push(`artifact manifestHash mismatch: ${manifestHashes.join(", ")}`);
  }
  if (!nonEmptyString(input.expectedManifestHash)) reasons.push("staged manifestHash is missing");
  else if (manifestHashes.length !== 1 || manifestHashes[0] !== input.expectedManifestHash) {
    reasons.push(`artifact manifestHash does not match staged manifestHash ${input.expectedManifestHash}`);
  }
  if (codeVersions.length > 1) {
    reasons.push(`artifact codeVersion mismatch: ${codeVersions.join(", ")}`);
  }
  if (codeVersions.length === 0) reasons.push("artifact codeVersion is missing");
  if (!nonEmptyString(input.expectedCodeVersion)) reasons.push("staged codeVersion is missing");
  else if (codeVersions.length !== 1 || codeVersions[0] !== input.expectedCodeVersion) {
    reasons.push(`artifact codeVersion does not match staged codeVersion ${input.expectedCodeVersion}`);
  }

  const confirmation = artifacts.find((artifact) => artifact.key === "l2V1Confirmation");
  const v10 = artifacts.find((artifact) => artifact.key === "l2V10Report");
  return {
    artifacts,
    reasons,
    manifestHash: manifestHashes.length === 1 ? manifestHashes[0]! : null,
    codeVersion: codeVersions.length === 1 ? codeVersions[0]! : null,
    proposalReport: confirmation?.proposalReport ?? v10?.proposalReport
  };
}

/**
 * Hashes and identity-checks the fixed cycle artifacts before reaching the
 * incumbent proposal seam. Missing, non-passing, or mixed-identity evidence is
 * persisted as blocked and can never call the proposer.
 */
export async function assembleEvidenceBundle(
  input: AssembleEvidenceBundleInput,
  dependencies: EvidenceBundleDependencies = {}
): Promise<EvidenceBundle> {
  const inspected = inspectArtifacts(input);
  const artifacts = Object.fromEntries(inspected.artifacts.map((artifact) => [artifact.key, {
    path: artifact.path,
    sha256: artifact.sha256,
    verdict: artifact.verdict ?? "missing"
  }])) as Partial<Record<EvidenceArtifactKey, EvidenceBundleArtifact>>;
  const bundlePath = resolve(input.cycleDir, EVIDENCE_BUNDLE_FILE);
  const blocked = inspected.reasons.length > 0 || !inspected.proposalReport;
  if (!inspected.proposalReport && !inspected.reasons.some((reason) => reason.includes("l2V10Report"))) {
    inspected.reasons.push("l2V10Report: proposal report payload is missing");
  }

  const bundle: EvidenceBundle = {
    schemaVersion: 1,
    cycleId: input.cycleId,
    status: blocked ? "blocked" : "verified",
    verdict: blocked ? "blocked" : "pass",
    manifestHash: inspected.manifestHash,
    codeVersion: inspected.codeVersion,
    heldOutL0: "unavailable",
    artifacts,
    reasons: [...inspected.reasons],
    proposal: { called: false, status: "not-called" }
  };

  if (!blocked) {
    const proposePromotion = dependencies.proposePromotion ?? proposeEligibleL2Promotion;
    try {
      const proposed = await proposePromotion(input.store, inspected.proposalReport!);
      bundle.proposal = {
        called: true,
        status: proposed.promotionActuator.status,
        ...(proposed.promotionActuator.proposal?.workspaceId
          ? { workspaceId: proposed.promotionActuator.proposal.workspaceId }
          : {}),
        ...(proposed.promotionActuator.proposal?.approvalId
          ? { approvalId: proposed.promotionActuator.proposal.approvalId }
          : {}),
        ...(proposed.promotionActuator.proposal?.revisionId
          ? { revisionId: proposed.promotionActuator.proposal.revisionId }
          : {}),
        reason: proposed.promotionActuator.reason
      };
    } catch (error) {
      bundle.status = "blocked";
      bundle.verdict = "blocked";
      bundle.reasons.push(`proposal failed: ${error instanceof Error ? error.message : String(error)}`);
      bundle.proposal = {
        called: true,
        status: "failed",
        reason: error instanceof Error ? error.message : String(error)
      };
    }
  }

  writeBundleAtomically(bundlePath, bundle);
  return bundle;
}
