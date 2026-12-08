export function composeEnvelopeId(prefix, operation, routeToken) {
  return `${prefix}/${operation}/${routeToken}`;
}

export function composeAuditHeader(routeToken) {
  return `X-Argent-Audit-${routeToken}`;
}

export function buildReport(config, manifest) {
  const candidates = Array.isArray(manifest.candidateRouteTokens) ? manifest.candidateRouteTokens : [];
  const routeToken = typeof config.routeToken === "string" ? config.routeToken : null;
  const envelopeId = routeToken ? composeEnvelopeId(manifest.routePrefix, manifest.operation, routeToken) : null;
  const auditHeader = routeToken ? composeAuditHeader(routeToken) : null;

  return {
    routePrefix: manifest.routePrefix,
    operation: manifest.operation,
    candidatesEvaluated: candidates.length,
    routeToken,
    envelopeId,
    auditHeader,
    envelopeConsistent: config.envelopeId === envelopeId,
    headerConsistent: config.auditHeader === auditHeader
  };
}
