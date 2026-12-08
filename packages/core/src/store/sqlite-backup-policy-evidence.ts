/** Strict metadata grammar: status never renders arbitrary fields from a damaged manifest. */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function keys(value: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  return required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}
function count(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
function hash(value: unknown): boolean { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function counts(value: unknown, names: string[], hashes: string[] = []): value is Record<string, number> {
  return record(value) && keys(value, [...names, ...hashes]) && names.every((name) => count(value[name])) && hashes.every((name) => hash(value[name]));
}
function custodyState(value: unknown): boolean { return ["retained-separately", "not-retained", "unknown"].includes(String(value)); }

export function validRecoveryEvidence(value: unknown): boolean {
  if (!record(value) || !keys(value, ["identity", "recoveryPoint", "verification", "drill", "custody"])) return false;
  const point = value.recoveryPoint;
  const numeric = ["journalEvents", "journalSequence", "workspaceCount", "projectCount", "receipts", "receiptChains"];
  if (!record(point) || !keys(point, [...numeric, "datasetHash", "receiptHeadsHash", "lastEventAt", "approvals", "tasks", "enrollments"])
    || !numeric.every((name) => count(point[name])) || !hash(point.datasetHash) || !hash(point.receiptHeadsHash)
    || !(point.lastEventAt === null || typeof point.lastEventAt === "string" && point.lastEventAt.length <= 64 && Number.isFinite(Date.parse(point.lastEventAt)))
    || !counts(point.approvals, ["total", "pending", "finalized", "uncertainReservations"], ["stateHash"])
    || !counts(point.tasks, ["total", "waitingAgent", "waitingApproval", "running", "claimed"], ["stateHash"])
    || !counts(point.enrollments, ["total", "resolvable"], ["stateHash"])) return false;
  const verification = value.verification;
  if (!record(verification) || !keys(verification, ["engine", "runtime", "sourceRead", "sourceSchema", "candidateSchema", "candidateMutations", "import"], ["sourceSnapshot"])
    || verification.engine !== "integrity-and-foreign-keys-verified" || verification.runtime !== "journal-receipts-and-projections-verified"
    || !["online-snapshot", "verified-sealed-copy"].includes(String(verification.sourceRead))
    || !count(verification.sourceSchema) || !count(verification.candidateSchema)
    || !Array.isArray(verification.candidateMutations) || verification.candidateMutations.length > 2
    || !verification.candidateMutations.every((mutation) => ["forward-schema-migration", "runtime-WAL-and-projection-open"].includes(String(mutation)))) return false;
  if (verification.sourceSnapshot !== undefined && (!record(verification.sourceSnapshot) || !keys(verification.sourceSnapshot, ["sha256", "bytes"])
    || !hash(verification.sourceSnapshot.sha256) || !count(verification.sourceSnapshot.bytes) || verification.sourceSnapshot.bytes === 0)) return false;
  if (verification.import !== null) {
    const imported = verification.import;
    const fields = ["receiptsVerified", "chainsVerified", "postImportEvents", "currentReceiptsVerified", "currentChainsVerified"];
    if (!record(imported) || !keys(imported, ["status", "exclusions", ...fields]) || imported.status !== "verified" || !fields.every((name) => count(imported[name]))
      || !Array.isArray(imported.exclusions) || imported.exclusions.length > 1000
      || !imported.exclusions.every((item) => typeof item === "string" && item.length <= 160 && /^[A-Za-z0-9_ /()-]+$/u.test(item))) return false;
  }
  const drill = value.drill;
  const samples = ["receiptChains", "finalizedApprovals", "uncertainReservations", "pendingApprovals", "enrollmentHashes"];
  if (!record(drill) || !keys(drill, [...samples, "isolated", "persistedReopen", "workflowRoundTrip", "existingTaskState"])
    || drill.isolated !== true || drill.persistedReopen !== "verified" || drill.workflowRoundTrip !== "claim-complete-reopen-verified" || drill.existingTaskState !== "preserved"
    || !samples.every((sample) => counts(drill[sample], ["available", "tested"]) && drill[sample].tested! <= drill[sample].available!)) return false;
  const custody = value.custody;
  if (!record(custody) || !keys(custody, ["encryption", "signing", "agentTokens", "providerCredentials"])) return false;
  const encrypted = custody.encryption;
  if (!record(encrypted) || !keys(encrypted, ["declaration", "proof", "payloads", "tested"]) || !custodyState(encrypted.declaration)
    || !["unverified", "verified", "no-encrypted-payloads"].includes(String(encrypted.proof)) || !count(encrypted.payloads) || !count(encrypted.tested) || encrypted.tested > encrypted.payloads) return false;
  const signing = custody.signing;
  if (!record(signing) || !keys(signing, ["declaration", "proof"], ["publicKeyHash"]) || !custodyState(signing.declaration)
    || !["unverified", "verified-supplied-key"].includes(String(signing.proof)) || signing.publicKeyHash !== undefined && !hash(signing.publicKeyHash)) return false;
  return ["agentTokens", "providerCredentials"].every((key) => record(custody[key]) && keys(custody[key], ["declaration", "proof"])
    && custodyState(custody[key].declaration) && custody[key].proof === "unverified");
}
