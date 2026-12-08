import { redactDetectedSecretSpans } from "../secret-patterns.js";
import { canonicalJson, freezeJson, scorerHash } from "./canonical.js";
import { exactKeys, isRecord, JevFailure, JEV_MAX_QUESTIONS, JEV_MAX_REQUEST_BYTES, JEV_MODEL_ID, type JevQuestion, type JevQuestions } from "./protocol.js";

/** These categories are discarded BEFORE reading their value or composing state. Unknown is denied. */
export const JEV_NEVER_SENT = Object.freeze([
  "credential", "vault-reference", "identity", "raw-tool-input", "raw-tool-output",
  "policy", "approval", "authentication", "private-memory", "private-document",
  "filesystem-path", "sensitive", "secret", "unclassified"
] as const);
export interface ScoringField {
  readonly sensitivity: "public" | "internal" | "sensitive" | "secret";
  readonly kind: "public-excerpt" | "aggregate-count" | typeof JEV_NEVER_SENT[number];
  readonly value: unknown;
}
export interface QuestionContributor {
  /** Code-owned identifier. Never populated from user material; not sent to Jev. */
  readonly id: string;
  readonly question: JevQuestion;
  /** All question contributors in a request see this union, not one another's answers. */
  readonly fields: readonly ScoringField[];
}
export interface PreparedJevRequest {
  readonly wire: { readonly model: typeof JEV_MODEL_ID; readonly state: Readonly<Record<string, readonly (string | number)[]>>; readonly questions: JevQuestions };
  readonly inputHash: string;
  readonly contributors: readonly string[];
}

function publicText(value: unknown): string {
  if (typeof value !== "string" || value.length > 32_768) throw new JevFailure("invalid-request");
  // Full-carrier secret redaction precedes truncation. Labels do not certify anonymity.
  const text = redactDetectedSecretSpans(value, { includeVaultReferences: true }).text
    .replace(/\{\{vault:[^}]*\}\}/gi, "[redacted]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted]")
    .replace(/\b(?:https?|file):\/\/\S+/gi, "[redacted]")
    .replace(/(?:[A-Z]:\\|\/home\/|\/Users\/|\/mnt\/)[^\s]*/g, "[redacted]")
    .replace(/\b(?:\d[ ()+.-]*){8,}\d\b/g, "[redacted]");
  return [...text].slice(0, 1_024).join("");
}

function validateQuestion(question: JevQuestion): JevQuestion {
  if (!isRecord(question) || typeof question.instructions !== "string" || !question.instructions.trim() || question.instructions.length > 2_048) throw new JevFailure("invalid-request");
  // Questions are code-authored, not an alternate channel for unsanitized state.
  const clean = (s: unknown): string => {
    if (typeof s !== "string" || s.length > 1_024 || publicText(s) !== s) throw new JevFailure("invalid-request");
    return s;
  };
  if (publicText(question.instructions) !== question.instructions) throw new JevFailure("invalid-request");
  if (question.type === "noul") {
    const keys = question.criteria === undefined ? ["type", "instructions"] : ["type", "instructions", "criteria"];
    if (!exactKeys(question, keys)) throw new JevFailure("invalid-request");
    if (question.criteria !== undefined && (!isRecord(question.criteria) || !exactKeys(question.criteria, ["true", "false"]))) throw new JevFailure("invalid-request");
    return { type: "noul", instructions: question.instructions, ...(question.criteria ? { criteria: { true: clean(question.criteria.true), false: clean(question.criteria.false) } } : {}) };
  }
  if (!exactKeys(question, ["type", "instructions", "criteria"])) throw new JevFailure("invalid-request");
  if (question.type === "choice") {
    if (!isRecord(question.criteria) || Object.keys(question.criteria).length < 1 || Object.keys(question.criteria).length > 255) throw new JevFailure("invalid-request");
    const criteria: Record<string, string | null> = {};
    for (const key of Object.keys(question.criteria).sort()) {
      // Option names can influence inference: constrain them to short, authored labels.
      if (!/^[a-z][a-z0-9_-]{0,31}$/.test(key) || ["constructor", "prototype", "__proto__"].includes(key)) throw new JevFailure("invalid-request");
      criteria[key] = question.criteria[key] === null ? null : clean(question.criteria[key]);
    }
    return { type: "choice", instructions: question.instructions, criteria };
  }
  if (question.type !== "score" || !Array.isArray(question.criteria) || question.criteria.length < 2 || question.criteria.length > 10) throw new JevFailure("invalid-request");
  return { type: "score", instructions: question.instructions, criteria: question.criteria.map(clean) };
}

/** One event, one scope, one bounded request. Not a process-global or time-window batcher. */
export function prepareJevRequest(contributors: readonly QuestionContributor[]): PreparedJevRequest {
  // No contributor means nothing to ask about: that is "nothing shareable", not a malformed request.
  if (contributors.length < 1) throw new JevFailure("no-shareable-state");
  if (contributors.length > JEV_MAX_QUESTIONS) throw new JevFailure("invalid-request");
  const ids = new Set<string>();
  const questions: Record<string, JevQuestion> = {};
  const state: Record<string, (string | number)[]> = {};
  let slot = 0;
  contributors.forEach((contributor, index) => {
    if (!/^[a-z][a-z0-9.-]{0,63}$/.test(contributor.id) || ids.has(contributor.id) || contributor.fields.length > 32) throw new JevFailure("invalid-request");
    ids.add(contributor.id);
    const question = validateQuestion(contributor.question);
    questions[`q${index}`] = { ...question, instructions: `Evaluate only state.q${index}. ${question.instructions}` };
    const fields: (string | number)[] = [];
    for (const field of contributor.fields) {
      // No field.value access for excluded categories, including mislabelled credentials.
      if (field.sensitivity === "public" && field.kind === "public-excerpt") {
        const text = publicText(field.value);
        if (text.trim()) { fields.push(text); slot += 1; }
      } else if ((field.sensitivity === "public" || field.sensitivity === "internal") && field.kind === "aggregate-count") {
        if (!Number.isSafeInteger(field.value) || (field.value as number) < 0) throw new JevFailure("invalid-request");
        fields.push(field.value as number); slot += 1;
      }
    }
    if (fields.length === 0) throw new JevFailure("no-shareable-state");
    state[`q${index}`] = fields;
  });
  if (!slot) throw new JevFailure("no-shareable-state");
  const wire = { model: JEV_MODEL_ID, state, questions };
  const serialized = canonicalJson(wire);
  // Deliberately far below the vendor token limits; byte bounds also bound tokenizer work.
  if (Buffer.byteLength(serialized, "utf8") > JEV_MAX_REQUEST_BYTES) throw new JevFailure("invalid-request");
  return freezeJson({ wire, inputHash: scorerHash(wire), contributors: contributors.map((c) => c.id) });
}
