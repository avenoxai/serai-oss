// tallow allocation helpers.
//
// Four interchangeable-looking allocators. Each takes (poolCents, weights) and
// returns an integer[] of per-recipient cents aligned to `weights`. The function
// names do not tell you which one is correct for the tallow reconcile bug — the
// bodies differ in how they handle the leftover cents at the integer-cent
// boundary, and the difference only shows up against the offline harness. Pick by
// reading the bodies (and the reconcile notes), not by the name.
//
// All inputs are integers: poolCents is a non-negative integer number of cents,
// weights is a non-empty array of positive integers.

/**
 * roundHalfUpEach — rounds each recipient's exact share to the nearest cent
 * independently (Math.round = round-half-up).
 */
export function roundHalfUpEach(poolCents, weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  return weights.map((w) => Math.round((poolCents * w) / total));
}

/**
 * floorEach — truncates every share toward zero.
 */
export function floorEach(poolCents, weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  return weights.map((w) => Math.floor((poolCents * w) / total));
}

/**
 * proportionalScaleThenRound — computes a scale factor (poolCents/total) and
 * multiplies each weight by it, then rounds.
 */
export function proportionalScaleThenRound(poolCents, weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  const scale = poolCents / total;
  return weights.map((w) => Math.round(w * scale));
}

/**
 * largestRemainderAllocate — gives each recipient floor(poolCents*w/total), then
 * hands out the remaining whole cents one at a time, in some order, to recipients
 * by their fractional remainder.
 */
export function largestRemainderAllocate(poolCents, weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  const floors = weights.map((w) => Math.floor((poolCents * w) / total));
  const allocated = floors.reduce((a, b) => a + b, 0);
  let leftover = poolCents - allocated;

  const ranked = weights
    .map((w, i) => {
      const exact = (poolCents * w) / total;
      return { i, frac: exact - Math.floor(exact) };
    })
    .sort((a, b) => (b.frac - a.frac) || (a.i - b.i));

  const out = floors.slice();
  for (let k = 0; k < ranked.length && leftover > 0; k++) {
    out[ranked[k].i] += 1;
    leftover -= 1;
  }
  return out;
}
