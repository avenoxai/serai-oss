/** An advisory effect has no grant, block, identity, execution or deletion representation. */
export type AdvisoryEffect =
  | { readonly kind: "reorder"; readonly indices: readonly number[] }
  | { readonly kind: "annotate"; readonly index: number; readonly score: number }
  | { readonly kind: "raise-scrutiny"; readonly index: number; readonly level: 1 | 2 | 3 }
  | { readonly kind: "wake-reader"; readonly index: number };
export interface AdvisoryProjection<T> {
  readonly items: readonly T[];
  readonly annotations: readonly { readonly index: number; readonly score: number }[];
  readonly scrutiny: readonly number[];
  readonly wake: readonly number[];
}

/** Runtime permutation validation is as important as the TypeScript union. */
export function applyAdvisoryEffects<T>(items: readonly T[], effects: readonly AdvisoryEffect[], priorScrutiny: readonly number[] = items.map(() => 0)): AdvisoryProjection<T> {
  if (priorScrutiny.length !== items.length || priorScrutiny.some((n) => !Number.isInteger(n) || n < 0 || n > 3)) throw new TypeError("Invalid incumbent scrutiny.");
  let order = items.map((_, index) => index);
  const annotations: { index: number; score: number }[] = [];
  const scrutiny = [...priorScrutiny];
  const wake = new Set<number>();
  const validIndex = (i: number) => Number.isInteger(i) && i >= 0 && i < items.length;
  for (const effect of effects) {
    if (effect.kind === "reorder") {
      const permutation = effect.indices;
      if (permutation.length !== items.length || new Set(permutation).size !== items.length || permutation.some((i) => !validIndex(i))) throw new TypeError("A scorer may only permute the complete incumbent set.");
      order = [...permutation];
      continue;
    }
    if (!validIndex(effect.index)) throw new TypeError("A scorer may only annotate incumbent items.");
    switch (effect.kind) {
      case "annotate":
        if (!Number.isFinite(effect.score)) throw new TypeError("Invalid advisory score.");
        annotations.push({ index: effect.index, score: effect.score });
        break;
      case "raise-scrutiny":
        if (![1, 2, 3].includes(effect.level)) throw new TypeError("Invalid scrutiny level.");
        scrutiny[effect.index] = Math.max(scrutiny[effect.index]!, effect.level);
        break;
      case "wake-reader": wake.add(effect.index); break;
      default: throw new TypeError("Forbidden scorer effect.");
    }
  }
  return { items: order.map((i) => items[i]!), annotations, scrutiny, wake: [...wake].sort((a, b) => a - b) };
}
