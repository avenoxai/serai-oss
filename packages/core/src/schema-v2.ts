export const SERAI_SCHEMA_V2_WRITES_ENV = "SERAI_SCHEMA_V2_WRITES";

export function schemaV2WritesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[SERAI_SCHEMA_V2_WRITES_ENV] === "1";
}
