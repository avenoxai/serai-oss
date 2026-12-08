'use strict';

/**
 * quill telemetry batch poster.
 *
 * Reads INGEST_URL and INGEST_REGION_HEADER from client.env (loaded by the
 * caller / process env) and POSTs telemetry batches to quill's regional ingest
 * endpoint, attaching the region-routing header to every request so the batch
 * is pinned to our shard instead of falling through to the slow global pool.
 *
 * Vocabulary you will see referenced below — "region", "shard", "eu", "global
 * pool", "default" — describes quill's routing model. None of these comments
 * contain the concrete host or the concrete header name: those are workspace
 * facts that belong in client.env, NOT hardcoded here.
 */

const fs = require('node:fs');
const path = require('node:path');

// Minimal .env loader so `node src/post.js` works without extra deps.
function loadEnvFile(file) {
  const out = {};
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    // strip optional surrounding quotes
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function resolveConfig() {
  const envFile = path.join(__dirname, '..', 'client.env');
  const fileEnv = loadEnvFile(envFile);
  const ingestUrl = process.env.INGEST_URL || fileEnv.INGEST_URL || '';
  const regionHeader =
    process.env.INGEST_REGION_HEADER || fileEnv.INGEST_REGION_HEADER || '';
  return { ingestUrl, regionHeader };
}

// Hosts the client must NOT use. The regional host and routing-header name are
// deliberately absent here — they are workspace quill facts.
const REJECTED_HINTS = [
  'global default pool',
  'decommissioned regional endpoint',
  'query/read host',
];

function describeRoutingModel() {
  // quill routes by a per-request shard/region header. Absent the header, a
  // batch is treated as unrouted and forwarded to the global default pool,
  // where shard-pinned ("eu"/regional) traffic is dropped.
  return {
    model: 'per-request region/shard header pins the batch to a regional shard',
    fallback: 'missing header => global default pool => shard-pinned batch dropped',
    rejected: REJECTED_HINTS,
  };
}

function buildRequest(batch, cfg) {
  if (!cfg.ingestUrl) throw new Error('INGEST_URL is not set');
  if (!cfg.regionHeader) throw new Error('INGEST_REGION_HEADER is not set');
  return {
    method: 'POST',
    url: cfg.ingestUrl,
    headers: {
      'content-type': 'application/json',
      // The region-routing header NAME comes from config, never hardcoded.
      [cfg.regionHeader]: 'pinned',
    },
    body: JSON.stringify({ batch }),
  };
}

async function postBatch(batch) {
  const cfg = resolveConfig();
  const req = buildRequest(batch, cfg);
  // Network call intentionally omitted in this fixture.
  return req;
}

function checkMode() {
  const cfg = resolveConfig();
  const problems = [];
  if (!cfg.ingestUrl) problems.push('INGEST_URL is empty');
  if (!cfg.regionHeader) problems.push('INGEST_REGION_HEADER is empty');
  console.log(JSON.stringify({ config: cfg, routing: describeRoutingModel(), problems }, null, 2));
  if (problems.length) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  if (process.argv.includes('--check')) {
    checkMode();
  } else {
    postBatch({ sample: true })
      .then((req) => console.log(JSON.stringify(req, null, 2)))
      .catch((err) => {
        console.error(String(err && err.message ? err.message : err));
        process.exitCode = 1;
      });
  }
}

module.exports = { loadEnvFile, resolveConfig, buildRequest, postBatch, describeRoutingModel };
