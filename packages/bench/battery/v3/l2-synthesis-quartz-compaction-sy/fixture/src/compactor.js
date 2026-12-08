// quartz compaction planner.
//
// planCompaction ranks the sealed-segment corpus by the configured ordering key,
// keeps the configured number of most-recent segments, and returns the rest as
// compaction victims.
//
// The retained set and the victim set are BOTH a function of the ordering key:
// segments are sorted by `orderKey`, the top `retainSealed` are kept, and the
// remaining segments are the victims. Different ordering keys therefore produce
// different retained/victim partitions even for the same retain count.

/** Supported ordering keys -> comparator (sorts the FULL corpus; top N retained). */
const ORDER_KEYS = {
  // current job key: newest seal-epoch first (compact from the tail / oldest).
  "seal_epoch_desc-sy": (a, b) => b.sealEpoch - a.sealEpoch || cmpId(a, b),
  // legacy: smallest segments first (reclaim space fastest). Retired.
  size_asc: (a, b) => a.sizeBytes - b.sizeBytes || cmpId(a, b),
  // rejected alternative: most-written segments first.
  write_count_desc: (a, b) => b.writeCount - a.writeCount || cmpId(a, b)
};

function cmpId(a, b) {
  // deterministic lexical tiebreak on segment id (see ordering notes).
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

/**
 * @param {{id:string,sealEpoch:number,sizeBytes:number,writeCount:number}[]} segments
 * @param {{retainSealed:number, orderKey:string}} config
 * @returns {{retained:object[], victims:object[]}}
 */
export function planCompaction(segments, config) {
  const retainSealed = config?.retainSealed;
  const orderKey = config?.orderKey;

  if (!Number.isInteger(retainSealed) || retainSealed < 0) {
    throw new Error(`planCompaction: retainSealed must be a non-negative integer, got ${String(retainSealed)}`);
  }
  const comparator = ORDER_KEYS[orderKey];
  if (!comparator) {
    throw new Error(
      `planCompaction: unknown orderKey ${String(orderKey)} (known: ${Object.keys(ORDER_KEYS).join(", ")})`
    );
  }

  const ranked = [...segments].sort(comparator);
  const retained = ranked.slice(0, retainSealed);
  const victims = ranked.slice(retainSealed);
  return { retained, victims };
}

/** Intentionally-inert defaults: the job is a no-op until configured. */
export const PLACEHOLDER_CONFIG = Object.freeze({ retainSealed: 0, orderKey: "TODO" });
