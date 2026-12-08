const invocationEnvelopeFields = new Set([
  "workspaceId",
  "projectId",
  "actorId",
  "approvalId",
  "sessionId",
  "runId",
  "idempotencyKey"
]);

function schemaAdvertisesField(inputSchema: Record<string, unknown> | undefined, field: string): boolean {
  if (!inputSchema) return false;
  const properties = inputSchema.properties;
  if (properties && typeof properties === "object" && !Array.isArray(properties)) {
    return Object.prototype.hasOwnProperty.call(properties, field);
  }
  return Object.prototype.hasOwnProperty.call(inputSchema, field);
}

/**
 * Keep invocation scope in the governed envelope instead of smuggling it into target input.
 * MCP handlers build ordinary object literals, so optional values also need JSON-wire
 * normalization before the catalog's closed-schema check sees them.
 */
export function normalizeGovernedMcpToolInput(
  inputSchema: Record<string, unknown> | undefined,
  toolInput: Record<string, unknown>
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(toolInput).filter(([field, value]) => {
    if (value === undefined) return false;
    if (!invocationEnvelopeFields.has(field)) return true;
    return schemaAdvertisesField(inputSchema, field);
  }));
}
