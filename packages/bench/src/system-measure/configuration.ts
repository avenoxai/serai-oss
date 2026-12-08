import { validateTailConfiguration, type TailConfiguration } from "./tail.js";
import { validateStoreLoadConfiguration, type StoreLoadConfiguration } from "./load-fixture.js";

export interface SystemMeasureConfiguration {
  storeReceipts: number;
  timingIterations: number;
  warmup: number;
  tail?: TailConfiguration;
  databaseFixture?: true;
  storeLoad?: StoreLoadConfiguration;
}

export function validateMeasureConfiguration(value: unknown): asserts value is SystemMeasureConfiguration {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid measurement configuration");
  const configuration = value as Record<string, unknown>;
  if (Object.keys(configuration).some(key => !["storeReceipts", "timingIterations", "warmup", "tail", "databaseFixture", "storeLoad"].includes(key))) {
    throw new Error("Unknown measurement configuration field");
  }
  for (const key of ["storeReceipts", "timingIterations", "warmup"] as const) {
    const minimum = key === "warmup" ? 0 : 1;
    const entry = configuration[key];
    if (!Number.isInteger(entry) || Number(entry) < minimum || Number(entry) > 1000) {
      throw new Error(`${key} must be an integer in ${minimum}..1000`);
    }
  }
  if (Object.hasOwn(configuration, "tail")) validateTailConfiguration(configuration.tail);
  if (Object.hasOwn(configuration, "databaseFixture") && configuration.databaseFixture !== true) {
    throw new Error("Database fixture collection requires explicit true");
  }
  if (Object.hasOwn(configuration, "storeLoad")) validateStoreLoadConfiguration(configuration.storeLoad);
}

export function isMeasureConfiguration(value: unknown): value is SystemMeasureConfiguration {
  try { validateMeasureConfiguration(value); return true; } catch { return false; }
}
