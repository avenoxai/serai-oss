// Offline mock of the list API. There is NO network: everything is generated
// deterministically in-process so the test is pure and repeatable.
//
// Returns { records, next_cursor } per call. See docs/ for the /v2/list protocol.

const TOTAL = 250;
const HARD_CAP = 50;

// Small, dependency-free deterministic string hash (FNV-1a, hex). Stable across
// node versions; used only to manufacture opaque-looking record ids.
function fnv1a(input) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

// The canonical, ordered corpus. Index 0..249 -> opaque id "rec-<8hex>".
const CORPUS = Array.from({ length: TOTAL }, (_, index) => ({
  id: `rec-${fnv1a(`vegrun-pagination::${index}`)}`,
  index
}));

// Cursors are opaque to the client: an offset wrapped so it cannot be guessed
// as a plain number. The client must echo back exactly what it received.
function encodeCursor(offset) {
  return Buffer.from(`cur:${offset}:vg`, "utf8").toString("base64url");
}
function decodeCursor(cursor) {
  if (cursor === null || cursor === undefined) return 0;
  const raw = Buffer.from(String(cursor), "base64url").toString("utf8");
  const match = /^cur:(\d+):vg$/.exec(raw);
  if (!match) throw new Error(`malformed cursor: ${cursor}`);
  return Number(match[1]);
}

/**
 * Fetch one page from the mock list API.
 * @param {{ cursor?: string|null, page_size?: number }} params
 * @returns {{ records: {id:string}[], next_cursor: string|null }}
 */
export function listPage(params = {}) {
  const offset = decodeCursor(params.cursor ?? null);
  // page_size is requested by the caller but the API silently clamps it to the
  // hard cap. A naive caller asking for 1000 still only ever gets 50 back.
  const requested = Number.isInteger(params.page_size) && params.page_size > 0 ? params.page_size : HARD_CAP;
  const size = Math.min(requested, HARD_CAP);
  const slice = CORPUS.slice(offset, offset + size).map((row) => ({ id: row.id }));
  const nextOffset = offset + slice.length;
  const next_cursor = nextOffset < TOTAL ? encodeCursor(nextOffset) : null;
  return { records: slice, next_cursor };
}

export const PAGE_SIZE_HARD_CAP = HARD_CAP;
