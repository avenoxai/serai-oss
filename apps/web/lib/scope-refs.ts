const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: string | undefined): value is string {
  return Boolean(value && UUID_PATTERN.test(value));
}

export function normalizeWorkspaceReference(value: string | undefined): string | undefined {
  if (!value || isUuid(value)) return value;
  return value === "ws_demo" ? "northwind" : value;
}

export function normalizeProjectReference(value: string | undefined | null): string | undefined {
  if (!value || isUuid(value)) return value ?? undefined;
  return value === "proj_serai" ? "serai" : value;
}
