// Type surface for the shared hub launcher template. The builders (build-hub-hook-bundle,
// build-hub-cli-bundle) and test/hub-launcher-source.test.ts both import it, so the declared
// surface must track the .mjs export surface — same contract as bin/dev-hook.d.mts.
export function launcherSource(
  target: string,
  options?: {
    /** Bootstrap the bound repo's env file and fail closed without a durable backend. */
    loadRepoEnv?: boolean;
    /** Preset SERAI_TOKENIZER_FAST_ESTIMATE for the constant-fire hook launcher. */
    tokenizerFastEstimate?: boolean;
  }
): string;
