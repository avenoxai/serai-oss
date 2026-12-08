import { SeededPrng } from "./prng.js";

const ONSETS = ["br", "cl", "dr", "fl", "gr", "kr", "pl", "pr", "sk", "tr", "v", "z"];
const NUCLEI = ["ael", "ain", "eo", "ia", "oa", "ui", "yr"];
const CODAS = ["b", "d", "k", "m", "n", "p", "r", "s", "t", "v", "x", "z"];

export interface NonsenseVocabulary {
  product: string;
  subsystem: string;
  anchor: string;
  metric: string;
  currentValue: string;
  deprecatedValue: string;
  tokens: string[];
}

function syllable(prng: SeededPrng): string {
  return `${prng.pick(ONSETS)}${prng.pick(NUCLEI)}${prng.pick(CODAS)}`;
}

export function makeNonsenseWord(prng: SeededPrng): string {
  return `${syllable(prng)}${syllable(prng)}`;
}

export function makeNonsenseVocabulary(seed: string | number): NonsenseVocabulary {
  const prng = new SeededPrng(`vocab:${seed}`);
  const product = makeNonsenseWord(prng);
  const subsystem = makeNonsenseWord(prng);
  const metric = `${makeNonsenseWord(prng)}-window`;
  const currentValue = `${makeNonsenseWord(prng)}-${prng.int(100, 999)}`;
  const deprecatedValue = `${makeNonsenseWord(prng)}-${prng.int(100, 999)}`;
  const anchor = `${product.toUpperCase()}-${prng.int(1000, 9999)}`;
  return {
    product,
    subsystem,
    anchor,
    metric,
    currentValue,
    deprecatedValue,
    tokens: [product, subsystem, metric, currentValue, deprecatedValue, anchor.toLowerCase()]
  };
}
