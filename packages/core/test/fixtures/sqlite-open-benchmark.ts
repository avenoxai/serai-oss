import { performance } from "node:perf_hooks";
import { createEmptyDataset } from "../../src/store/in-memory.js";
import { SqliteHubStore } from "../../src/store/sqlite.js";
const start = performance.now();
const store = new SqliteHubStore(createEmptyDataset(), process.argv[2]!, { createIfMissing: false });
const openedMs = performance.now() - start;
const dataset = store.snapshot();
store.close();
console.log(JSON.stringify({ openedMs, maxRssKiB: process.resourceUsage().maxRSS, receipts: dataset.receipts.length, hooks: dataset.hookEvents.length }));
