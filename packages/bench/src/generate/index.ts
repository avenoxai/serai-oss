import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BenchScenario } from "../types.js";
import { normalizeSeedSlug } from "./prng.js";
import { generateL0Scenario, type GenerateL0Options, listL0Templates } from "./templates.js";

export { SeededPrng, normalizeSeedSlug } from "./prng.js";
export { makeNonsenseVocabulary, makeNonsenseWord, type NonsenseVocabulary } from "./vocab.js";
export {
  CONTEXT_RELEVANCE_VALUES,
  CONTEXT_SKILL_AXIS_DECLARATIONS,
  FAILURE_RECOVERY_PROMPT_FRAGMENT_AXIS,
  L2_BATTERY_TEMPLATE_NAMES,
  generateL2Battery,
  listL2Templates,
  resolveL2Template,
  serializeL2Battery,
  writeL2Battery,
  type ContextRelevance,
  type FailureRecoveryStrategy,
  type GeneratedContextSkillMetadata,
  type GeneratedFailureRecoveryMetadata,
  type GeneratedL2Battery,
  type GeneratedL2TaskSpec,
  type GenerateL2Options,
  type L2BatteryTemplateName
} from "./l2.js";
export {
  GENERATED_CREATED_AT,
  GENERATED_NOW_ISO,
  generateL0Scenario,
  listL0Templates,
  type GenerateL0Options,
  type SyntheticL0TemplateName
} from "./templates.js";

export function scenarioFileName(scenario: BenchScenario): string {
  return `${scenario.scenarioId}.json`;
}

export function serializeScenario(scenario: BenchScenario): string {
  return `${JSON.stringify(scenario, null, 2)}\n`;
}

export function writeL0Scenario(options: GenerateL0Options & { outDir: string }): string {
  const scenario = generateL0Scenario(options);
  mkdirSync(options.outDir, { recursive: true });
  const path = join(options.outDir, scenarioFileName(scenario));
  writeFileSync(path, serializeScenario(scenario));
  return path;
}

export function resolveTemplate(value: string): GenerateL0Options["template"] {
  const templates = listL0Templates();
  if ((templates as readonly string[]).includes(value)) return value as GenerateL0Options["template"];
  throw new Error(`Unknown L0 generator template '${value}'. Available: ${templates.join(", ")}`);
}

export function normalizeGeneratorSeed(seed: string): string {
  return normalizeSeedSlug(seed);
}
