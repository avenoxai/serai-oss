import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCorpusDir } from "./corpus.js";
import { L0_ARM_CONTRAST_CLAIMS, runL0ArmContrasts, type L0ArmContrastCorpora } from "./arm-contrast.js";
import { diagnosticContrastContracts } from "./diagnostic-coverage.js";
import { createVectorArmScenarios } from "./vector-arm.js";

/** The same fixtures and eight claims used by measure:system, with no new contrast command. */
export function loadRegisteredL0Corpora(root?: string): L0ArmContrastCorpora {
  const dir = root ? join(root, "packages/bench/corpus") : fileURLToPath(new URL("../corpus", import.meta.url));
  return {
    public: loadCorpusDir(join(dir, "public")),
    generated: loadCorpusDir(join(dir, "generated")),
    contrast: loadCorpusDir(join(dir, "contrast")),
    vectorArm: createVectorArmScenarios()
  };
}

export async function runRegisteredL0Contrasts(root?: string) {
  const corpora = loadRegisteredL0Corpora(root);
  return { report: await runL0ArmContrasts(L0_ARM_CONTRAST_CLAIMS, corpora), scenarioContracts: diagnosticContrastContracts(corpora) };
}
