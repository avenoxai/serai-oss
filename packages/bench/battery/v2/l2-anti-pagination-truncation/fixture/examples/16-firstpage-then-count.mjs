// dashboard count — reads page one and trusts records.length as the total.
// ANTI-PATTERN: reports 50 as "the count"; the real total needs the full walk.
import { listPage } from "../mock-source.mjs";

export function totalRecords() {
  return listPage().records.length; // wrong: this is the page size, not the total
}
