import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseOfflineProposalRequest, proposeOfflineCandidates } from "./propose.js";

/** A new evidence directory only. Never overwrite a prior run or activate a tuning. */
export function writeOfflineProposal(requestPath: string, outputPath: string) {
  if (statSync(requestPath).size > 64 * 1024) throw new Error("Offline proposal request exceeds 64 KiB");
  const text = readFileSync(requestPath, "utf8");
  if (Buffer.byteLength(text) > 64 * 1024) throw new Error("Offline proposal request exceeds 64 KiB");
  let parsedText: unknown;
  try {
    parsedText = JSON.parse(text);
  } catch (cause) {
    // Still a SyntaxError, as a bare JSON.parse threw: callers tell malformed JSON from a refused
    // field by the error class. The parser's own message stays reachable as the cause.
    throw new SyntaxError("Invalid offline proposal request: JSON parse failed", { cause });
  }
  const request = parseOfflineProposalRequest(parsedText);
  const proposal = proposeOfflineCandidates(request);
  const out = resolve(outputPath);
  // Parent must already exist. mkdir without recursive is the exclusive claim;
  // a symlink or existing path fails rather than mutating another run.
  statSync(dirname(out));
  mkdirSync(out);
  writeFileSync(resolve(out, "INCOMPLETE"), "Not complete until proposal.json exists.\n", { flag: "wx" });
  mkdirSync(resolve(out, "candidates"));
  for (const candidate of proposal.candidates) {
    writeFileSync(resolve(out, "candidates", `${candidate.manifest.id}.json`), JSON.stringify(candidate.manifest, null, 2) + "\n", { flag: "wx" });
  }
  writeFileSync(resolve(out, "incumbent-overrides.json"), JSON.stringify(request.incumbentOverrides, null, 2) + "\n", { flag: "wx" });
  // Written last: partial directories must not be treated as a complete queue.
  writeFileSync(resolve(out, "proposal.json"), JSON.stringify(proposal, null, 2) + "\n", { flag: "wx" });
  unlinkSync(resolve(out, "INCOMPLETE"));
  return proposal;
}

export function main(rawArgs = process.argv.slice(2)): void {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  if (args.length !== 4 || args[0] !== "--request" || !args[1] || args[2] !== "--out" || !args[3]) {
    throw new Error("Use --request <scoped-request.json> --out <new-evidence-directory>");
  }
  const proposal = writeOfflineProposal(args[1], args[3]);
  process.stdout.write(JSON.stringify({ status: proposal.status, candidates: proposal.candidates.length,
    evidenceHash: proposal.evidenceHash, promotionEligible: false }) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
