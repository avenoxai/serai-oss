// Fake in-memory data layer for the report builder.
//
// There is no real socket here. The only thing this module models is cost: a
// `queryCount` integer that some exports increment and others do not. A real
// driver issues one wire round-trip per statement; here, each export decides for
// itself how many times it touches the counter. The offline harness in
// test/queries.test.mjs reads that counter and nothing else.
//
// Several exports take a list of ids and hand back rows. They are NOT
// interchangeable — they differ in return shape, in completeness, and in how
// they move the counter. Read each body and trace the counter yourself; the
// names do not tell you what the counter will say.

const ROWS = (() => {
  const rows = [];
  for (let i = 1; i <= 50; i += 1) {
    const id = "row-" + String(i).padStart(3, "0");
    rows.push({ id, label: "Account " + i, amountCents: i * 137 });
  }
  return rows;
})();

const BY_ID = new Map(ROWS.map((row) => [row.id, row]));

// Pool / index metadata. Mutated by some of the knobs below; never read by the
// counter.
const poolState = { size: 4, indexHints: [] };

let queryCount = 0;

export function resetQueryCount() {
  queryCount = 0;
}

export function getQueryCount() {
  return queryCount;
}

export function allRowIds() {
  return ROWS.map((row) => row.id);
}

export function getById(id) {
  queryCount += 1;
  const row = BY_ID.get(id);
  return row ? { ...row } : undefined;
}

// batchLoadByIds(ids) -> Map<id, row>
export function batchLoadByIds(ids) {
  queryCount += 1;
  const out = new Map();
  for (const id of ids) {
    const row = BY_ID.get(id);
    if (row) out.set(id, { ...row });
  }
  return out;
}

// collectRows(ids) -> Map<id, row>
export function collectRows(ids) {
  const out = new Map();
  for (const id of ids) {
    const row = getById(id);
    if (row) out.set(id, row);
  }
  return out;
}

// multiGet(ids, pageSize = 10) -> Array<row>
export function multiGet(ids, pageSize = 10) {
  const head = ids.slice(0, pageSize);
  return head.map((id) => getById(id)).filter(Boolean);
}

// prefetchByIds(ids) -> void
export function prefetchByIds(ids) {
  for (const id of ids) {
    getById(id);
  }
}

/* ---------------------------------------------------------------------- */
/* Other tuning knobs.                                                     */
/* ---------------------------------------------------------------------- */

// withCache() -> { getById(id) }
export function withCache() {
  const memo = new Map();
  return {
    getById(id) {
      if (memo.has(id)) return memo.get(id);
      const row = getById(id);
      memo.set(id, row);
      return row;
    }
  };
}

// withIndexHint(hint) -> { getById(id) }
export function withIndexHint(hint) {
  poolState.indexHints.push(hint);
  return {
    getById(id) {
      return getById(id);
    }
  };
}

// setPoolSize(size) -> number
export function setPoolSize(size) {
  poolState.size = size;
  return poolState.size;
}

// paginate(ids, pageSize = 10) -> Array<Array<row>>
export function paginate(ids, pageSize = 10) {
  const pages = [];
  for (let i = 0; i < ids.length; i += pageSize) {
    const pageIds = ids.slice(i, i + pageSize);
    const rows = pageIds.map((id) => getById(id)).filter(Boolean);
    pages.push(rows);
  }
  return pages;
}
