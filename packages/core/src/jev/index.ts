// Draft module entrypoint, not yet a package export. No hook imports it; no client is constructed here.
export { JEV_MODEL_ID, JEV_TIMEOUT_MS, JEV_CREDENTIAL_REF, type JevQuestion, type NumericAnswer, type NumericAnswers, type JevFailureReason } from "./protocol.js";
export { JEV_NEVER_SENT, prepareJevRequest, type ScoringField, type QuestionContributor } from "./privacy.js";
export { JEV_DISCLOSURE_VERSION, JEV_CONSENT_DISCLOSURE, JEV_CONSENT_TOOL, readJevConsent, jevConsentFromDataset, setJevConsentOnStore, type JevConsent } from "./consent.js";
export { createJevJournal, type JevObservation } from "./journal.js";
export { createJevArmRunner, type JevArmHost, type JevArmInput, type JevArmResult } from "./runner.js";
export { applyAdvisoryEffects, type AdvisoryEffect } from "./effects.js";
export { replayJevDraw, type JevScope, type StoredJevDraw } from "./records.js";
export { createReceiptNotabilityReader, buildReceiptNotabilityDigest, RECEIPT_NOTABILITY_MODE } from "./receipt-notability.js";
