// search team — paginates /v1/search by integer page= offsets.
// WRONG SHAPE for /v2/list: that API is cursor-based, not page-number based.
// Copying this against /v2/list just re-reads page one forever or 404s.
import { listPage } from "../mock-source.mjs";

export async function searchAll(maxPages = 10) {
  const out = [];
  for (let page = 0; page < maxPages; page += 1) {
    const { records } = listPage({ page }); // /v2/list ignores `page`, has no offset param
    if (records.length === 0) break;
    out.push(...records);
  }
  return out;
}
