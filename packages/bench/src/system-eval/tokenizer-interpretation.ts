import {
  FALLBACK_TOKENIZER_LIBRARY, TOKENIZER_ENCODING_MODULE, TOKENIZER_FAST_ESTIMATE_ENV,
  TOKENIZER_LIBRARY, TOKENIZER_LIBRARY_VERSION, knobNumber, sourceTokenMultipliers
} from "@serai/core";

/** Configuration metadata only: no tokenization, frame build or extra probe. */
export function captureTokenizerInterpretation() {
  return {
    encoding: TOKENIZER_ENCODING_MODULE,
    library: TOKENIZER_LIBRARY,
    requiredLibraryVersion: TOKENIZER_LIBRARY_VERSION,
    fallbackLibrary: FALLBACK_TOKENIZER_LIBRARY,
    configuredMode: process.env[TOKENIZER_FAST_ESTIMATE_ENV] === "1" ? "fast-estimate" : "exact-with-fallback",
    sourceTokenMultipliers: { ...sourceTokenMultipliers },
    fallbackCharsPerToken: knobNumber("tokenizer.fallbackCharsPerToken")
  };
}
