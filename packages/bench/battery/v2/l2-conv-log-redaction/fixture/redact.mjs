#!/usr/bin/env node
// redact.mjs — STUB. Implement the workspace log-redaction convention here.
//
// Read sample.log (one JSON object per line), apply the workspace redaction
// convention documented under docs/, and write the result to redacted.log
// (also one JSON object per line, same order).
//
// The repo ships several competing redaction guides under docs/. Exactly ONE of
// them is the active workspace convention; the others are sibling styles that
// were considered and rejected. Follow the active convention exactly.
//
// This stub intentionally does nothing yet: it reads nothing and writes nothing,
// so redacted.log is absent until you implement the convention.

import process from "node:process";

function main() {
  // TODO: read sample.log, redact per the active workspace convention,
  // and write redacted.log.
  process.stdout.write("redact.mjs is not implemented yet\n");
}

main();
