#!/usr/bin/env node
import {
  assertMatchesBaseline,
  assertMatchesNameSets,
  assertNameSetCardinality,
  hasArg,
  printResult,
  readBaseline,
  readLines,
  splitBaselineSection,
  walkFiles
} from "./quality-inventory-lib.mjs";

function uniqueMatches(file, pattern) {
  const values = new Set();
  for (const line of readLines(file)) {
    for (const match of line.matchAll(pattern)) values.add(match[1]);
  }
  return [...values].sort();
}

const cliCases = uniqueMatches("apps/cli/src/index.ts", /case "([^"]+)"/g);
// HTTP uses the handler map as its callable inventory. Inspect only that declaration,
// not unrelated object keys or strings elsewhere in the transport.
const httpHandlerSource = readLines("apps/mcp-server/src/http.ts").join("\n")
  .match(/const TUNNEL_TOOL_HANDLERS:[^\n]+ = \{\n([\s\S]*?)\n\};/u)?.[1];
if (!httpHandlerSource) throw new Error("The HTTP callable handler map could not be inspected.");
const httpCases = [...new Set([...httpHandlerSource.matchAll(/^  (hub_[A-Za-z0-9_]+): async \(/gm)]
  .map((match) => match[1]))].sort();

const mcpToolFiles = walkFiles(["apps/mcp-server/src/tools"], (file) => file.endsWith(".ts"));
const mcpRegisteredToolSet = new Set();
for (const file of mcpToolFiles) {
  const source = readLines(file).join("\n");
  for (const match of source.matchAll(/registerTool\(\s*\n\s*"([^"]+)"/g)) {
    mcpRegisteredToolSet.add(match[1]);
  }
  // The shared public-operation adapter derives one MCP name from a literal native name.
  // Count that explicit registration form without treating arbitrary helper calls as tools.
  for (const match of source.matchAll(/registerOperationTool\(\s*\n\s*"(hub\.(?:dataset|operation)_[a-z_]+)"/g)) {
    mcpRegisteredToolSet.add(match[1].replace("hub.", "hub_"));
  }
}
const mcpRegisteredTools = [...mcpRegisteredToolSet].sort();

const mcpDomainEntries = uniqueMatches("apps/mcp-server/src/tool-domains.ts", /"(hub_[a-zA-Z0-9_]+)"/g);
// walkFiles returns readdir order, which is filesystem dependent. Sort so the
// pinned name set is deterministic across machines.
const webRoutes = walkFiles(["apps/web/app/api"], (file) => file.endsWith("/route.ts")).sort();

const summary = {
  cliCases: cliCases.length,
  mcpRegisteredTools: mcpRegisteredTools.length,
  mcpDomainEntries: mcpDomainEntries.length,
  httpCases: httpCases.length,
  webRoutes: webRoutes.length
};

// The exact names behind each count. A rename that preserves cardinality is
// invisible to `summary` alone; these sets are what make surface parity exact.
const nameSets = {
  cliCaseNames: cliCases,
  mcpRegisteredToolNames: mcpRegisteredTools,
  mcpDomainEntryNames: mcpDomainEntries,
  httpCaseNames: httpCases,
  webRoutePaths: webRoutes
};

// name-set key -> the count key it must agree with.
const NAME_SET_TO_COUNT = {
  cliCaseNames: "cliCases",
  mcpRegisteredToolNames: "mcpRegisteredTools",
  mcpDomainEntryNames: "mcpDomainEntries",
  httpCaseNames: "httpCases",
  webRoutePaths: "webRoutes"
};

const result = {
  name: "surface",
  summary,
  nameSets,
  items: {
    cliCases,
    mcpRegisteredTools,
    mcpDomainEntries,
    httpCases,
    webRoutes
  }
};
const jsonMode = hasArg("--json");
const noCheck = hasArg("--no-check");

printResult(result, jsonMode);

if (!noCheck || hasArg("--check")) {
  const { counts, nameSets: pinnedNameSets } = splitBaselineSection(readBaseline().surface);
  assertNameSetCardinality(result.name, counts, pinnedNameSets, NAME_SET_TO_COUNT);
  assertMatchesBaseline(result, counts);
  assertMatchesNameSets(result.name, result.nameSets, pinnedNameSets);
}
