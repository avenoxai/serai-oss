import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { buildPromotionRecord, type L2RunReport } from "@serai/bench";
import { evaluateVerifierChallenges, evaluateVerifierProof } from "@serai/core/verification";
import { nodeVerifierProfileDigest, runHostVerifierProof, type HostVerifierProofInput } from "../src/verification-proof-runner.js";

const exec = promisify(execFile);
const roots: string[] = [];
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

type Mode = "correct" | "always-pass" | "always-reject" | "project-blind" | "skipped" | "error" | "drift-config" | "no-output" | "oversized-output" | "array-outcome" | "timeout" | "inherited-pipe" |
  "pass-negatives-skip-references" | "pass-negatives-crash-references";
async function fixture(mode: Mode = "correct", badProject: { workspace: string; project: string } = { workspace: "workspace", project: "foreign" }) {
  // The collector refuses a symlinked root, and the platform temp directory can be one.
  const root = await realpath(await mkdtemp(join(tmpdir(), "serai-verifier-proof-"))); roots.push(root);
  const env = { PATH: process.env.PATH, HOME: root, LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = async (...args: string[]) => (await exec("git", args, { cwd: root, env, timeout: 10_000 })).stdout.trim();
  await Promise.all(["checks", "fixtures", "src"].map((path) => mkdir(join(root, path))));
  // The checker sees fixture data, never the separately admitted expected outcome.
  const checker = `import { readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
const value = JSON.parse(readFileSync(0, "utf8"));
const mode = ${JSON.stringify(mode)};
if (mode === "error") throw new Error("fixture checker crashed");
if (mode === "timeout") { setInterval(() => {}, 60_000); await new Promise(() => {}); }
if (mode === "inherited-pipe") {
  const child = spawn(process.execPath, ["-e", 'process.stdout.on("error", () => process.exit(0)); setInterval(() => process.stdout.write("."), 10); setTimeout(() => process.exit(0), 8000);'],
    { stdio: ["ignore", "inherit", "inherit"] });
  child.unref();
}
if (mode === "no-output") process.exit(0);
if (mode === "array-outcome") { process.stdout.write(JSON.stringify({ outcome: ["pass"], evidence: ["bad-protocol"] })); process.exit(0); }
if (mode === "oversized-output") { process.stdout.write("x".repeat(32 * 1024)); process.exit(0); }
if (mode === "drift-config") writeFileSync(new URL("./config.json", import.meta.url), '{"changed":true}');
const valid = value.workspace === "workspace" && (mode === "project-blind" || value.project === "project");
if (mode === "pass-negatives-crash-references" && valid) throw new Error("fixture checker crashed");
const outcome = mode === "skipped" ? "skipped" : mode === "always-pass" ? "pass" :
  mode === "always-reject" ? "behavioral-reject" :
  mode === "pass-negatives-skip-references" ? (valid ? "skipped" : "pass") :
  mode === "pass-negatives-crash-references" ? "pass" : valid ? "pass" : "behavioral-reject";
process.stdout.write(JSON.stringify({ outcome, evidence: ["fixture-process-result"] }));
if (mode === "inherited-pipe") process.exit(0);
`;
  await writeFile(join(root, "checks/check.mjs"), checker);
  await writeFile(join(root, "checks/config.json"), "{}\n");
  await writeFile(join(root, "src/candidate.ts"), "export const candidate = 1;\n");
  for (const [id, workspace, project] of [
    ["good-workspace", "workspace", "project"], ["bad-workspace", "foreign", "project"],
    ["good-project", "workspace", "project"], ["bad-project", badProject.workspace, badProject.project]
  ] as const) await writeFile(join(root, `fixtures/${id}.json`), JSON.stringify({ workspace, project }));
  await git("init", "--quiet");
  await git("config", "user.name", "Verifier fixture");
  await git("config", "user.email", "verifier-fixture@example.test");
  await git("add", "checks/check.mjs", "checks/config.json", "src/candidate.ts", "fixtures");
  await git("commit", "--quiet", "-m", "fixture reviewed checker and challenges");
  const base = await git("rev-parse", "HEAD");
  await writeFile(join(root, "src/candidate.ts"), "export const candidate = 2;\n");
  await git("add", "src/candidate.ts");
  await git("commit", "--quiet", "-m", "fixture candidate");
  const head = await git("rev-parse", "HEAD");
  const cases: HostVerifierProofInput["admission"]["cases"] = ["workspace", "project"].flatMap((checkId) =>
    [true, false].map((valid) => ({ id: `${valid ? "good" : "bad"}-${checkId}`,
      criterionId: "scope-correctness", checkId, fixturePath: `fixtures/${valid ? "good" : "bad"}-${checkId}.json`,
      expected: valid ? "pass" as const : "behavioral-reject" as const, required: true, applicable: true })));
  const input: HostVerifierProofInput = {
    collection: { repoRoot: root, identity: {
      schemaVersion: 1, workspaceId: "workspace", projectId: "project", taskId: "fixture-task", generation: 2,
      criterionSnapshotDigest: hash("independently admitted scope contract"), executionBase: base, executionHead: head,
      transportProfileDigest: nodeVerifierProfileDigest("checks/check.mjs"), sandboxProfileDigest: hash("disposable fixture root"), inputVersions: []
    }, files: [
      { role: "verifier", path: "checks/check.mjs", source: "base" },
      { role: "config", path: "checks/config.json", source: "base" },
      { role: "input", path: "src/candidate.ts", source: "head" },
      ...cases.map((c) => ({ role: "fixture" as const, path: c.fixturePath, source: "base" as const }))
    ] },
    admission: { requiredChecks: ["workspace", "project"].map((checkId) => ({ criterionId: "scope-correctness", checkId })),
      cases, provenance: "host-attested-independent", provenanceRefs: ["host-review:fixture-contract"] },
    verifierPath: "checks/check.mjs"
  };
  return { root, input, git };
}

describe("read-only host verifier proof runner", () => {
  it("runs real positive and negative processes, collects pre/post bytes, and joins the current acceptance output", async () => {
    const f = await fixture();
    const run = await runHostVerifierProof(f.input);
    expect(run.executedCases).toBe(4);
    expect(run.report).toMatchObject({ verdict: "supported", identity: { status: "matched" },
      independence: "host-attested", coverage: { requiredChecks: 2, coveredChecks: 2 }, landingAuthority: false });
    expect(run.execution).toEqual({ descendantCleanup: "not-attested", issues: [] });
    expect(await f.git("status", "--porcelain=v1")).toBe("");
    const evidenceInput = { l2Report: {} as L2RunReport, verifierChallenges: run.evidence.challenges!,
      verifierInputObservations: { before: run.evidence.before, after: run.evidence.after } };
    // The same JSON cannot attest its own independently reviewed provenance.
    expect(buildPromotionRecord(evidenceInput).verifierProof.verdict).toBe("unproven");
    const record = buildPromotionRecord(evidenceInput, { admission: run.admission,
      observedEvidence: run.hostObservedEvidence, requireVerifierProof: true });
    expect(record.verifierProof.verdict).toBe("supported");
    expect(record.verifierProofRequired).toBe(true);
    expect(record.landingAuthority).toBe(false);
    // Deliberately absent L2 evidence still holds; checker proof does not fill unrelated gates.
    expect(record.decision).toBe("hold");
    expect(record.failures.missingEvidence.some((item) => item.path === "verifierProof")).toBe(false);
  });

  it.each([
    ["always-pass", "weak"], ["project-blind", "weak"], ["always-reject", "unproven"],
    ["skipped", "unproven"], ["error", "unproven"], ["no-output", "unproven"], ["oversized-output", "unproven"], ["array-outcome", "unproven"]
  ] as const)("exposes the executed %s checker despite a matching identity", async (mode, verdict) => {
    const f = await fixture(mode); const run = await runHostVerifierProof(f.input);
    expect(run.executedCases).toBe(4);
    expect(run.report.identity.status).toBe("matched");
    expect(run.report.verdict).toBe(verdict);
    expect(run.report.coverage.coveredChecks).toBe(0);
    expect(run.report.landingAuthority).toBe(false);
    if (mode === "array-outcome") expect(run.evidence.challenges!.observations.every((o) => o.outcome === "verifier-error")).toBe(true);
    expect(JSON.stringify(run.report)).not.toContain("fixture checker crashed");
  });

  it("does not run a checker whose working bytes changed after the admitted base", async () => {
    const f = await fixture();
    await writeFile(join(f.root, "checks/check.mjs"), "process.stdout.write('passed');\n");
    const run = await runHostVerifierProof(f.input);
    expect(run.executedCases).toBe(0);
    expect(run.report).toMatchObject({ verdict: "unproven", identity: { status: "drifted", driftFields: ["files"] } });
  });

  it("reaps timed-out checker processes and records verifier errors for every applicable case", async () => {
    const f = await fixture("timeout");
    f.input.caseTimeoutMs = 100;
    f.input.collection.identity.transportProfileDigest = nodeVerifierProfileDigest("checks/check.mjs", 100);
    const run = await runHostVerifierProof(f.input);
    expect(run.executedCases).toBe(4);
    expect(run.evidence.challenges!.observations.every((observation) => observation.outcome === "verifier-error")).toBe(true);
    expect(run.report.verdict).toBe("unproven");
  });

  it("bounds inherited pipes after the direct child exits without signalling its stale process group", async () => {
    // One check, two executed cases, and a deadline far above Node start-up: the direct child has
    // exited long before it, and the grandchild holding the pipes outlives it.
    const f = await fixture("inherited-pipe");
    f.input.admission.requiredChecks = f.input.admission.requiredChecks.filter((check) => check.checkId === "workspace");
    f.input.admission.cases = f.input.admission.cases.filter((c) => c.checkId === "workspace");
    f.input.collection.files = f.input.collection.files.filter((file) => !file.path.endsWith("-project.json"));
    f.input.caseTimeoutMs = 1_500;
    f.input.collection.identity.transportProfileDigest = nodeVerifierProfileDigest("checks/check.mjs", 1_500);
    const run = await runHostVerifierProof(f.input);
    expect(run.executedCases).toBe(2);
    expect(run.report.verdict).toBe("unproven");
    expect(run.execution).toEqual({ descendantCleanup: "not-attested", issues: ["unconfirmed-descendant-cleanup"] });
  }, 20_000);

  it("refuses post-run configuration drift even when all executed cases passed their expectations", async () => {
    const f = await fixture("drift-config");
    const run = await runHostVerifierProof(f.input);
    expect(evaluateVerifierChallenges(run.evidence.challenges!).admitted).toBe(true);
    expect(run.report).toMatchObject({ verdict: "unproven", identity: { status: "drifted", driftFields: ["files"] } });
  });

  it("snapshots the independently required mapping before asynchronous collection", async () => {
    const f = await fixture();
    const pending = runHostVerifierProof(f.input);
    f.input.admission.cases.length = 0;
    const run = await pending;
    expect(run.executedCases).toBe(4);
    expect(run.admission.cases).toHaveLength(4);
    expect(run.report.verdict).toBe("supported");
  });

  it("refuses an arbitrary no-op callback borrowing the manifest of an unused checker", async () => {
    const f = await fixture();
    await expect(runHostVerifierProof({ ...f.input,
      execute: async () => ({ outcome: "pass", evidence: ["forged"] }) } as HostVerifierProofInput))
      .rejects.toThrow("Invalid host verifier runner.");
  });

  it("refuses a substituted entry or transport profile before execution", async () => {
    const f = await fixture();
    await expect(runHostVerifierProof({ ...f.input, verifierPath: "checks/substitute.mjs" }))
      .rejects.toThrow("Invalid host verifier runner.");
    f.input.collection.identity.transportProfileDigest = hash("weaker transport");
    await expect(runHostVerifierProof(f.input)).rejects.toThrow("Invalid host verifier runner.");
  });

  it("does not let a candidate replace the separate host snapshot with forged passing outcomes", async () => {
    const f = await fixture("always-pass"); const run = await runHostVerifierProof(f.input);
    for (const observation of run.evidence.challenges!.observations) {
      observation.outcome = observation.caseId.startsWith("bad-") ? "behavioral-reject" : "pass";
    }
    expect(evaluateVerifierChallenges(run.evidence.challenges!).admitted).toBe(true);
    const proof = evaluateVerifierProof(run.evidence, run.admission, run.hostObservedEvidence);
    // The forged copy is never supported, and the always-pass checker the host actually ran
    // stays weak instead of dissolving into an unproven hold.
    expect(proof.verdict).toBe("weak");
    expect(proof.issues).toEqual(expect.arrayContaining(["host-observation-mismatch", "host-observed:negative-passed"]));
    const record = buildPromotionRecord({ l2Report: {} as L2RunReport, verifierChallenges: run.evidence.challenges!,
      verifierInputObservations: { before: run.evidence.before, after: run.evidence.after } },
    { admission: run.admission, observedEvidence: run.hostObservedEvidence, requireVerifierProof: true });
    expect(record.verifierSensitivity.admitted).toBe(true);
    expect(record.decision).toBe("reject");
  });

  it.each(["pass-negatives-skip-references", "pass-negatives-crash-references"] as const)(
    "keeps a %s checker weak, and rejected when the host requires the proof", async (mode) => {
      // The host watched both negatives pass. That is decisive on its own: the references that
      // skipped or crashed leave the evidence incomplete, they do not make the checker less weak.
      const f = await fixture(mode); const run = await runHostVerifierProof(f.input);
      expect(run.executedCases).toBe(4);
      const outcomes = Object.fromEntries(run.evidence.challenges!.observations.map((o) => [o.caseId, o.outcome]));
      const incomplete = mode === "pass-negatives-skip-references" ? "skipped" : "verifier-error";
      expect(outcomes).toEqual({ "bad-project": "pass", "bad-workspace": "pass", "good-project": incomplete, "good-workspace": incomplete });
      expect(run.report.sensitivity.verdict).toBe("unproven");
      expect(run.report).toMatchObject({ verdict: "weak", identity: { status: "matched" }, coverage: { coveredChecks: 0 }, landingAuthority: false });
      expect(run.report.issues).toEqual(expect.arrayContaining(["host-observed:negative-passed", `sensitivity:${incomplete}`]));
      const promote = (evidence: typeof run.evidence) => buildPromotionRecord({ l2Report: {} as L2RunReport,
        verifierChallenges: evidence.challenges!, verifierInputObservations: { before: evidence.before, after: evidence.after } },
      { admission: run.admission, observedEvidence: run.hostObservedEvidence, requireVerifierProof: true });
      expect(promote(run.evidence).decision).toBe("reject");
      // A submission that hides the passes and fills in the references is no better off.
      const forged = structuredClone(run.evidence);
      for (const observation of forged.challenges!.observations) {
        observation.outcome = observation.caseId.startsWith("bad-") ? "behavioral-reject" : "pass";
        observation.evidence = ["forged"];
      }
      expect(evaluateVerifierChallenges(forged.challenges!).admitted).toBe(true);
      expect(evaluateVerifierProof(forged, run.admission, run.hostObservedEvidence).verdict).toBe("weak");
      expect(promote(forged).decision).toBe("reject");
      expect(JSON.stringify(run.report)).not.toContain("fixture checker crashed");
    });

  it("refuses one negative fixture file offered as the evidence for two required checks", async () => {
    // A project-blind checker rejects the foreign-workspace fixture. Counted under both checks,
    // that one rejection would cover a project check nothing ever exercised.
    const f = await fixture("project-blind");
    f.input.admission.cases.find((c) => c.id === "bad-project")!.fixturePath = "fixtures/bad-workspace.json";
    f.input.collection.files = f.input.collection.files.filter((file) => file.path !== "fixtures/bad-project.json");
    const run = await runHostVerifierProof(f.input);
    expect(run.executedCases).toBe(0);
    expect(run.report).toMatchObject({ verdict: "unproven", coverage: { requiredChecks: null, coveredChecks: null }, issues: ["shared-negative-evidence"] });
  });

  it("refuses the same negative bytes under two paths, and a negative that is a reference's bytes", async () => {
    // Distinct evidence is decided by content hash: a copy under another name is the same evidence.
    const copied = await fixture("project-blind", { workspace: "foreign", project: "project" });
    const shared = await runHostVerifierProof(copied.input);
    expect(shared.executedCases).toBe(0);
    expect(shared.report).toMatchObject({ verdict: "unproven", coverage: { requiredChecks: null, coveredChecks: null }, issues: ["shared-negative-evidence"] });
    // A negative with a reference's exact bytes cannot be rejected by a checker that passes the reference.
    const same = await fixture("correct", { workspace: "workspace", project: "project" });
    const contradictory = await runHostVerifierProof(same.input);
    expect(contradictory.executedCases).toBe(0);
    expect(contradictory.report.issues).toEqual(["negative-evidence-matches-reference"]);
  });

  it.each(["self-authored", "unavailable"] as const)("runs nothing for %s challenge admission", async (provenance) => {
    const f = await fixture(); f.input.admission.provenance = provenance;
    const run = await runHostVerifierProof(f.input);
    expect(run.executedCases).toBe(0);
    expect(run.report.verdict).toBe("unproven");
  });

  it("runs nothing when the independently required second check has no negative case", async () => {
    const f = await fixture(); f.input.admission.cases = f.input.admission.cases.filter((c) => c.id !== "bad-project");
    const run = await runHostVerifierProof(f.input);
    expect(run.executedCases).toBe(0);
    expect(run.report.issues).toEqual(["required-check-negative-gap"]);
  });
});
