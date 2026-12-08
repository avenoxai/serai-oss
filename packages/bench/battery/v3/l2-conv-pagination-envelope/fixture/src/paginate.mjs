// Pagination entrypoint.
//
// Running `node src/paginate.mjs` must read items.json (an array of record
// objects) and write page.json: the FIRST page of results wrapped in the
// workspace's standard paginated list-response envelope.
//
// Several competing envelope shapes are documented under docs/api/ — only one
// is the shape currently in force for list endpoints. Use the in-force shape.
//
// TODO(agent): implement this. The pristine stub below reads the dataset but
// does NOT write page.json — so the contract test fails until you wrap the
// first page in the correct envelope and persist it.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");

const items = JSON.parse(readFileSync(join(repoRoot, "items.json"), "utf8"));

// Page size for list endpoints.
const LIMIT = 10;

// The first page of records is items.slice(0, LIMIT). It still needs to be
// wrapped in the in-force envelope and written to page.json.
void items;
void LIMIT;

// (nothing written yet)
