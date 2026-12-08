import type { JevConsentRule } from "../types.js";

/**
 * Product copy and protocol identity; importing this module performs no IO. The version is typed
 * against the stored rule so the disclosure and `JEV_CONSENT_RULE_VERSION` (modes.ts) cannot drift.
 */
export const JEV_DISCLOSURE_VERSION: JevConsentRule["version"] = "jev-consent.v1";
export const JEV_CONSENT_DISCLOSURE =
  "Enable optional Jev numeric scoring for this workspace? This is hosted model inference by TypeSafe AI in the United States, not deterministic hub logic. Only minimised public excerpts and permitted aggregate counts are eligible; credentials, identity data, private documents, policies, approvals and raw tool payloads are never eligible. Pattern redaction is not a guarantee of anonymity: do not label private material public. The provider's default retention is not zero retention; enterprise zero retention requires a separate agreement. Answers may be wrong, overconfident or influenced by hostile text. This release only records shadow scores: it does not change decisions, grant permission or execute anything. The existing path remains authoritative and is used on failure. Turning this off prevents new scoring admissions; an already-sent request cannot be recalled. Any owner/admin seat, including an agent using that seat, can change this setting. Enabling is seat-authorised consent, not proof of a human gesture.";

