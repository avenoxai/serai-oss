#!/usr/bin/env node
// Smoke test for the Exa web-search API.
// Runs a real /search call and prints the top results so you can confirm the
// key works end to end. Self-contained raw fetch (no build step required).
//
//   node --env-file=.env scripts/smoke-exa.mjs
//   node --env-file=.env scripts/smoke-exa.mjs "your custom query"

const apiKey = process.env.EXA_API_KEY;

if (!apiKey || apiKey.startsWith("<")) {
  console.error("✗ Missing EXA_API_KEY — paste a real key into .env first (get one at https://dashboard.exa.ai).");
  process.exit(1);
}

const query = process.argv[2] ?? "Exa web search API for AI agents";

const start = Date.now();
const response = await fetch("https://api.exa.ai/search", {
  method: "POST",
  headers: { "content-type": "application/json", "x-api-key": apiKey },
  body: JSON.stringify({
    query,
    type: "auto",
    numResults: 5,
    contents: { highlights: true }
  })
});
const latencyMs = Date.now() - start;

if (!response.ok) {
  console.error(`✗ Exa /search → ${response.status}: ${await response.text()} (${latencyMs}ms)`);
  process.exit(1);
}

const data = await response.json();
const results = data.results ?? [];

console.log(`✓ Exa /search "${query}" → ${results.length} results (${latencyMs}ms)`);
if (typeof data.costDollars?.total === "number") {
  console.log(`  cost: $${data.costDollars.total}`);
}
for (const [i, r] of results.entries()) {
  console.log(`  ${i + 1}. ${r.title ?? "(untitled)"}`);
  console.log(`     ${r.url}`);
  if (r.highlights?.[0]) {
    console.log(`     ↳ ${r.highlights[0].slice(0, 120)}${r.highlights[0].length > 120 ? "…" : ""}`);
  }
}
