/** Read-only host composition; not a command parser or a source of admission authority. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import {
  buildAdmittedVerifierChallengePlan, compareVerificationManifests, evaluateVerifierProof, isVerificationInputPath,
  type VerifierObservation, type VerifierOutcome, type VerifierProofAdmission,
  type VerifierProofEvidence, type VerifierProofReport
} from "@serai/core/verification";
import { collectVerificationInputManifest, type VerificationCollectionInput } from "./verification-input-collector.js";

const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024;
const hashBytes = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const invalid = () => new Error("Invalid host verifier runner.");
class NodeCaseError extends Error {
  constructor(readonly issue: "verifier-process-failed" | "unconfirmed-descendant-cleanup") {
    super("Verifier process evidence is unavailable.");
  }
}

export interface HostVerifierProofInput {
  collection: Omit<VerificationCollectionInput, "observation">;
  /** Resolved under the host's independent review policy, never from candidate output. */
  admission: Omit<VerifierProofAdmission, "expectedManifest">;
  /** Exact declared base verifier entry. Arbitrary callbacks, programs and argv are unsupported. */
  verifierPath: string;
  caseTimeoutMs?: number;
}

export interface HostVerifierProofRun {
  admission: VerifierProofAdmission;
  evidence: VerifierProofEvidence;
  /** Separate host-owned observation snapshot; candidate JSON cannot replace this context. */
  hostObservedEvidence: VerifierProofEvidence;
  report: VerifierProofReport;
  executedCases: number;
  execution: { descendantCleanup: "not-attested"; issues: string[] };
}

/** Identity of this fixed local Node transport; this makes no claim of a filesystem sandbox. */
export function nodeVerifierProfileDigest(verifierPath: string, caseTimeoutMs = 10_000): string {
  if (!isVerificationInputPath(verifierPath) || !verifierPath.endsWith(".mjs") ||
    !Number.isSafeInteger(caseTimeoutMs) || caseTimeoutMs < 1 || caseTimeoutMs > 10_000) throw invalid();
  return hashBytes(JSON.stringify({ protocol: "serai.node-verifier.stdin-json.v1", verifierPath,
    node: process.version, platform: process.platform, caseTimeoutMs, maxOutputBytes: MAX_OUTPUT_BYTES,
    termination: process.platform === "win32" ? "direct-child-while-running" : "owned-process-group-while-child-running",
    environment: "PATH,HOME=repoRoot,LANG=C,TZ=UTC;no-inherited-node-options" }));
}

async function readFixtureBytes(path: string): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > MAX_INPUT_BYTES) throw invalid();
    const bytes = Buffer.alloc(Math.min(MAX_INPUT_BYTES + 1, before.size + 1)); let length = 0;
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, null);
      if (read.bytesRead === 0) break;
      length += read.bytesRead;
    }
    const after = await handle.stat();
    if (length > MAX_INPUT_BYTES || before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs) throw invalid();
    return bytes.subarray(0, length);
  } finally { await handle.close(); }
}

/** The fixed runner sends exact collected fixture bytes on stdin; it never sends expected verdicts. */
async function executeNodeCase(root: string, verifierPath: string, bytes: Buffer, timeout: number): Promise<{
  outcome: VerifierOutcome; evidence: string[];
}> {
  const stdout = await new Promise<string>((resolve, reject) => {
    const grouped = process.platform !== "win32";
    let failed = false; let exited = false; let outputBytes = 0; let errorBytes = 0;
    let issue: NodeCaseError["issue"] = "verifier-process-failed";
    const output: Buffer[] = [];
    const child = spawn(process.execPath, [join(root, verifierPath)], {
      cwd: root, detached: grouped, stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: root, LANG: "C", TZ: "UTC" }
    });
    const terminate = () => {
      failed = true;
      if (!exited && child.exitCode === null && child.signalCode === null) {
        if (grouped && child.pid) {
          try { process.kill(-child.pid, "SIGKILL"); } catch { /* The owned child may have just exited. */ }
        }
        child.kill("SIGKILL");
      } else issue = "unconfirmed-descendant-cleanup";
      // After the direct child exits its process-group id can be reused. Never signal it;
      // bound our remaining pipe handles and report that descendant cleanup is unconfirmed.
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
    };
    const deadline = setTimeout(terminate, timeout);
    child.once("error", () => { failed = true; });
    child.once("close", (code, signal) => {
      clearTimeout(deadline);
      if (failed || code !== 0 || signal) reject(new NodeCaseError(issue));
      else resolve(Buffer.concat(output, outputBytes).toString("utf8"));
    });
    child.once("exit", () => { exited = true; });
    child.stdout.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) terminate(); else output.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      errorBytes += chunk.length;
      if (errorBytes > MAX_OUTPUT_BYTES) terminate();
    });
    // A checker that exits without consuming stdin is still judged on every negative case.
    child.stdin.on("error", () => {});
    child.stdin.end(bytes);
  });
  const result: unknown = JSON.parse(stdout);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw invalid();
  const value = result as Record<string, unknown>;
  if (Object.keys(value).length !== 2 || typeof value.outcome !== "string" ||
    !["pass", "behavioral-reject", "verifier-error", "skipped"].includes(value.outcome) ||
    !Array.isArray(value.evidence) || value.evidence.length > 10 || !value.evidence.every((ref) =>
      typeof ref === "string" && ref.trim().length > 0 && ref.length <= 256)) throw invalid();
  return { outcome: value.outcome as VerifierOutcome, evidence: value.evidence as string[] };
}

/**
 * Collect immutable base/head inputs and observe working bytes before/after the exact admitted
 * Node entry executes. No process runs on admission or pre-run identity failure. Each direct child
 * has bounded output/deadline and is reaped before continuing. This grants no permission, writes no
 * hub data, and installs no sandbox; the host must already authorize the read-only checker.
 */
export async function runHostVerifierProof(input: HostVerifierProofInput): Promise<HostVerifierProofRun> {
  if (!input || Object.keys(input).some((key) => !["collection", "admission", "verifierPath", "caseTimeoutMs"].includes(key))) throw invalid();
  const timeout = input.caseTimeoutMs ?? 10_000;
  const profileDigest = nodeVerifierProfileDigest(input.verifierPath, timeout);
  const collection = structuredClone(input.collection);
  const admitted = structuredClone(input.admission);
  const verifierPath = input.verifierPath;
  if (collection.identity.transportProfileDigest !== profileDigest || !collection.files.some((file) =>
    file.path === verifierPath && file.role === "verifier" && file.source === "base")) throw invalid();
  const expectedManifest = await collectVerificationInputManifest({ ...collection, observation: "pinned" });
  const admission: VerifierProofAdmission = { ...admitted, expectedManifest };
  const evidence: VerifierProofEvidence = { before: null, after: null, challenges: null };
  let executedCases = 0;
  const executionIssues = new Set<string>();
  const result = (): HostVerifierProofRun => {
    const hostObservedEvidence = structuredClone(evidence);
    return { admission, evidence, hostObservedEvidence,
      report: evaluateVerifierProof(evidence, admission, hostObservedEvidence), executedCases,
      execution: { descendantCleanup: "not-attested", issues: [...executionIssues].sort() } };
  };
  try { evidence.challenges = buildAdmittedVerifierChallengePlan(admission); }
  catch { return result(); }
  try { evidence.before = await collectVerificationInputManifest({ ...collection, observation: "worktree" }); }
  catch { return result(); }
  if (compareVerificationManifests(expectedManifest, evidence.before).length > 0) return result();
  for (const c of evidence.challenges.cases) {
    const observed: VerifierObservation = { workspaceId: c.workspaceId, projectId: c.projectId, caseId: c.id,
      inputDigest: c.inputDigest, verifierDigest: c.verifierDigest, outcome: "skipped", evidence: [] };
    if (c.applicable && (c.required || c.expected === "behavioral-reject")) {
      try {
        const path = admission.cases.find((item) => item.id === c.id)!.fixturePath;
        const bytes = await readFixtureBytes(join(collection.repoRoot, path));
        observed.inputDigest = hashBytes(bytes);
        if (observed.inputDigest !== c.inputDigest) throw invalid();
        executedCases++;
        const output = await executeNodeCase(collection.repoRoot, verifierPath, bytes, timeout);
        observed.outcome = output.outcome; observed.evidence = output.evidence;
      } catch (error) {
        observed.outcome = "verifier-error";
        if (error instanceof NodeCaseError) executionIssues.add(error.issue);
      }
    }
    evidence.challenges.observations.push(observed);
  }
  try { evidence.after = await collectVerificationInputManifest({ ...collection, observation: "worktree" }); }
  catch { /* Missing post-run bytes keep proof unavailable; child stderr and paths stay private. */ }
  return result();
}
