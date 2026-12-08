import { fileURLToPath, pathToFileURL } from "node:url";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { applyTuningOverrides } from "@serai/core";
import { offlineAdmissionExitCode } from "./offline-admission.js";
import { loadCorpusDir } from "./corpus.js";
import { L2_HUB_V2_TUNING_OVERRIDES } from "./l2/arm-specs.js";
import { runRegisteredL0Contrasts } from "./registered-l0-diagnostics.js";
import { CONTEXT_DELIVERY_OBSERVATION_LIMITS, parseContextDeliveryObservations, resolveReadinessIncumbentSpec, runContextReadinessOffline } from "./context-readiness-offline.js";

/** Strict admission joins every supplied evidence axis; failure dominates missing evidence. */
export function strictContextReadinessExitCode(
  quality: "PASS" | "FAIL" | "UNKNOWN",
  diagnostic: "COMPLETE" | "FAIL" | "INCOMPLETE",
  delivery?: "PASS" | "FAIL" | "UNKNOWN" | "INCOMPLETE"
): number {
  const qualityCode = offlineAdmissionExitCode(quality);
  const deliveryCode = delivery === undefined ? 0
    : offlineAdmissionExitCode(delivery === "FAIL" ? "FAIL" : delivery === "PASS" ? "PASS" : "UNKNOWN");
  const diagnosticCode = offlineAdmissionExitCode(diagnostic === "FAIL" ? "FAIL"
    : diagnostic === "COMPLETE" ? "PASS" : "UNKNOWN");
  return qualityCode === 1 || diagnosticCode === 1 || deliveryCode === 1
    ? 1 : qualityCode || diagnosticCode || deliveryCode;
}

/** A caller-supplied capture file is bounded before parsing, even if it grows while read. */
export function readContextDeliveryObservationFile(path: string) {
  const fd = openSync(resolve(path), "r");
  try {
    const buffer = Buffer.alloc(CONTEXT_DELIVERY_OBSERVATION_LIMITS.maxFileBytes + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = readSync(fd, buffer, used, buffer.length - used, used);
      if (count === 0) break;
      used += count;
    }
    if (used > CONTEXT_DELIVERY_OBSERVATION_LIMITS.maxFileBytes) throw new Error("Context delivery observation file exceeds 6 MiB.");
    return parseContextDeliveryObservations(buffer.subarray(0, used).toString("utf8"));
  } finally { closeSync(fd); }
}

// Both identities are stated by the caller: --code-version names the source, --incumbent names
// the baseline the candidate is compared against. Neither is inherited, so a deployed workspace
// override cannot silently disappear between tiers (W-37-2).
export async function main(rawArgs = process.argv.slice(2)): Promise<void> {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const usage = "Use --code-version <source-identity> --incumbent <path|default> [--strict] [--corpus public|all|quality] [--candidate-overrides <path>] [--delivery-observations <path>]; this runner never invokes a model or provider.";
  const valueFlags = new Set(["--code-version", "--incumbent", "--corpus", "--candidate-overrides", "--delivery-observations"]);
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const name = args[index]!;
    if (seen.has(name) || (name !== "--strict" && !valueFlags.has(name))) throw new Error(`Invalid readiness argument ${name}. ${usage}`);
    seen.add(name);
    if (valueFlags.has(name)) {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error(`${name} requires a value. ${usage}`);
    }
  }
  const flag = (name: string): string | undefined => {
    const index = args.indexOf(name);
    return index < 0 ? undefined : args[index + 1];
  };
  const codeVersion = flag("--code-version");
  const incumbentSpec = flag("--incumbent");
  const corpusName = flag("--corpus") ?? "public";
  if (!codeVersion?.trim() || !incumbentSpec?.trim()) throw new Error(usage);
  if (corpusName !== "public" && corpusName !== "all" && corpusName !== "quality") throw new Error("Readiness corpus must be public, all or quality.");
  const readJson = (path: string): unknown => JSON.parse(readFileSync(resolve(path), "utf8"));
  const incumbent = resolveReadinessIncumbentSpec(incumbentSpec, readJson);
  const candidatePath = flag("--candidate-overrides");
  const deliveryPath = flag("--delivery-observations");
  const deliveryObservations = deliveryPath ? readContextDeliveryObservationFile(deliveryPath) : undefined;
  const candidateValues = candidatePath ? readJson(candidatePath) : L2_HUB_V2_TUNING_OVERRIDES;
  if (!candidateValues || typeof candidateValues !== "object" || Array.isArray(candidateValues)) throw new Error("Candidate overrides must be a JSON object of knob values.");
  const corpus = loadCorpusDir(fileURLToPath(new URL("../corpus/public", import.meta.url)));
  if (corpusName === "all" || corpusName === "quality") corpus.push(...loadCorpusDir(fileURLToPath(new URL("../corpus/generated", import.meta.url))));
  if (corpusName === "quality") corpus.push(...loadCorpusDir(fileURLToPath(new URL("../corpus/context-quality", import.meta.url))));
  const contrasts = await runRegisteredL0Contrasts();
  const report = runContextReadinessOffline(corpus, {
    contrastReport: contrasts.report, contrastScenarioContracts: contrasts.scenarioContracts,
    candidateLabel: candidatePath ?? "existing L2 hub-v2 tuning, offline compiler projection only",
    candidateTuning: applyTuningOverrides(incumbent.tuning, candidateValues as Record<string, unknown>, 1),
    incumbentTuning: incumbent.tuning,
    incumbentLabel: incumbent.label,
    declaredKeys: Object.keys(candidateValues),
    codeVersion,
    deliveryObservations
  });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if (seen.has("--strict")) {
    process.exitCode = strictContextReadinessExitCode(
      report.quality.byArm["hub-candidate"].status,
      report.diagnosticCoverage.admission.status,
      deliveryPath ? report.delivery.status : undefined
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
