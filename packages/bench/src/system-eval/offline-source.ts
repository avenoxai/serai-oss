import { captureMeasurementIdentity } from "../measurement-identity.js";
import { bridgeSystemMeasurementReport, type SystemMeasureDiagnosticBridge } from "../system-measure/admission.js";
import { createSystemMeasureContract, type SystemMeasureContract } from "../system-measure/contract.js";
import { readSystemMeasureReport } from "../system-measure/report.js";
import { databaseExecutionSourceDigest } from "../system-measure/database.js";
import { readContainedStableJson } from "./perf/report-reader.js";

export interface OfflineSystemEvidence extends SystemMeasureDiagnosticBridge {
  artifactSha256: string | null;
  readError: string | null;
}

/** Diagnostic-only join. Each release source still satisfies its own independent obligation. */
export function readOfflineSystemEvidence(root: string, path: string, now: Date): OfflineSystemEvidence {
  let report: unknown;
  let artifactSha256: string | null = null;
  let readError: string | null = null;
  let expectedContract: SystemMeasureContract | undefined;
  try {
    const observation = readContainedStableJson(root, path);
    report = observation.value;
    artifactSha256 = observation.sha256;
  } catch { readError = "Offline evidence unavailable, malformed, unstable or outside the selected root"; }
  // The declared workload is bounded metadata. Derive its obligations from current
  // fixtures and collector code, never from the artifact's embedded contract.
  try { expectedContract = createSystemMeasureContract(root, readSystemMeasureReport(report).configuration); }
  catch { /* Missing current fixtures remain explicit unverified evidence. */ }
  let expectedDatabaseSourceDigest: string | undefined;
  if (expectedContract?.configuration.databaseFixture) {
    try { expectedDatabaseSourceDigest = databaseExecutionSourceDigest(root); }
    catch { /* Missing current DAO source remains incomplete execution evidence. */ }
  }
  return {
    ...bridgeSystemMeasurementReport(report, {
      expectedContract,
      expectedDatabaseSourceDigest,
      expectedIdentity: captureMeasurementIdentity(root, "offline-system"),
      now: now.toISOString()
    }),
    artifactSha256,
    readError
  };
}
