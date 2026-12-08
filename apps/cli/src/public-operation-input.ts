import {
  parsePublicOperationInput, publicOperationContracts,
  type PublicOperationInput, type PublicOperationName
} from "@serai/core";
import { parseCsv, parseJsonFlag, parseMetadata } from "./cli-validators.js";

// Only spelling/encoding conventions live here. Field inventory, accepted shapes and defaults
// come from core; an added canonical field is automatically carried by --input and by a same-name
// declared flag, without another hand-written projection in every operation handler.
const flagAliases: Record<string, string> = {
  sourceReceiptId: "sourceReceipt", goalProfileId: "goal", recipeId: "recipe",
  playbookSkillSlug: "playbookSkill", runbookDocumentId: "documentId",
  assignedActorId: "targetActor", outcomeSummary: "summary", cycleLimit: "limit"
};
const jsonFields = new Set(["rowSchema", "kpis", "reportedKpis", "where", "aggregates", "orderBy"]);
const csvFields = new Set(["dims", "groupBy"]);
const explicitFlags = new Set(["status", "role", "limit"]);
const referenceFields = new Set(["goalProfileId", "recipeId", "playbookSkillSlug", "runbookDocumentId", "scheduleId"]);

export function publicOperationFlagProvided(argv: string[], name: string): boolean {
  return argv.some(arg => arg === `--${name}` || arg.startsWith(`--${name}=`));
}

export function publicOperationCliInput<N extends PublicOperationName>(input: {
  name: N;
  flags: Record<string, unknown>;
  argv: string[];
  /** Resolved positionals and operation-specific encodings, never identity or scope. */
  overrides?: Record<string, unknown>;
  /** Ingest's --input is the row batch; query's --input is decoded by its read handler. */
  inputIsDomainObject?: boolean;
}): PublicOperationInput<N> {
  const { name, flags, argv } = input;
  const decoded = input.inputIsDomainObject === false
    ? {}
    : parseJsonFlag<Record<string, unknown>>(flags.input, "input");
  const values = decoded === undefined ? {} : decoded;
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    throw new Error("--input must be a JSON operation input object.");
  }
  const result = { ...values };
  for (const key of Object.keys(publicOperationContracts[name])) {
    if (Object.hasOwn(input.overrides ?? {}, key)) continue;
    const flag = flagAliases[key] ?? key;
    if (explicitFlags.has(flag) && !publicOperationFlagProvided(argv, flag)) continue;
    const value = flags[flag];
    if (value === undefined) continue;
    if (jsonFields.has(key)) result[key] = parseJsonFlag(value, flag);
    else if (csvFields.has(key)) result[key] = parseCsv(value);
    else if (key === "metadata") result[key] = parseMetadata(value);
    else if (key === "cycleLimit" || key === "limit") result[key] = Number(value);
    else if (name === "hub.operation_update" && referenceFields.has(key) && value === "null") result[key] = null;
    else result[key] = value;
  }
  for (const [key, value] of Object.entries(input.overrides ?? {})) {
    if (value !== undefined || !Object.hasOwn(result, key)) result[key] = value;
  }
  // Lists use their explicit CLI convention in the read handler; every mutation has the same
  // parsed domain contract as the native invocation and MCP wrapper.
  return parsePublicOperationInput(name, result);
}
