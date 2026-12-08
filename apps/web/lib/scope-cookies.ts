export const SCOPE_WORKSPACE_COOKIE = "serai_workspace_id";
export const SCOPE_PROJECT_COOKIE = "serai_project_id";
export const SCOPE_ENV_COOKIE = "serai_env";
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

export type EnvironmentScope = "Demo" | "Staging" | "Production";

export const ENVIRONMENT_SCOPES: readonly EnvironmentScope[] = ["Demo", "Staging", "Production"];

export function isEnvironmentScope(value: unknown): value is EnvironmentScope {
  return typeof value === "string" && (ENVIRONMENT_SCOPES as readonly string[]).includes(value);
}

export function writeScopeCookie(name: string, value: string) {
  if (typeof document === "undefined") return;
  const encoded = encodeURIComponent(value);
  document.cookie = `${name}=${encoded}; path=/; max-age=${COOKIE_MAX_AGE}; SameSite=Lax`;
}
