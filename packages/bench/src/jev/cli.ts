import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { check, MASTER_FLAG, object, readSpec, scoped, text } from "./contract.js";
import type { Family, Primitive, Run, Split } from "./contract.js";
import { analyse } from "./analyse.js";
import { fitCalibration, validateCalibration } from "./calibration.js";
import type { CalRow, ValidatedCalibration } from "./calibration.js";
import { readEvaluation, evaluateSealed } from "./evaluator.js";
import { starter } from "./fixtures.js";
import { buildPlan, estimate } from "./plan.js";
import { readScenario, seal } from "./protocol.js";
import type { SealedSet } from "./protocol.js";
import { readJournal, runToFile } from "./runner.js";
import { compareShadow, freezeRecipe } from "./shadow.js";
import type { Recipe, ShadowSidecar } from "./shadow.js";
import { fakeTransport, liveTransport } from "./transport.js";

const read = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
/** No hub registration, core import, store construction or network side effect on module import. */
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<unknown> {
  const command = argv[0] ?? "help", options = new Map<string, string>();
  const switches = new Set(["--allow-real-data", "--fake"]);
  for (let i = 1; i < argv.length; i++) {
    const key = argv[i]!; check(key.startsWith("--") && !options.has(key), "CLI: invalid or duplicate option");
    if (switches.has(key)) options.set(key, "true");
    else { const value = argv[++i]; check(value !== undefined && !value.startsWith("--"), `CLI: value required for ${key}`); options.set(key, value); }
  }
  const get = (key: string) => text(options.get(`--${key}`), `--${key}`);
  if (command === "help") return { commands: ["dry-run", "fake", "live", "analyse", "sources", "starter", "calibrate", "seal", "freeze", "evaluate", "report-heldout", "shadow", "j6-export", "bench-drafts"],
    usage: "pnpm --filter @serai/bench exec tsx src/jev/cli.ts <command> --workspace <id> ...; see jev/README.md" };
  const enabled = env[MASTER_FLAG] === "1";
  if (["live", "fake", "evaluate"].includes(command) && !enabled) return { disabled: true, flag: MASTER_FLAG }; // No key/corpus/client/file access.
  const workspaceId = get("workspace"); scoped(workspaceId);
  const spec = readSpec(read(options.get("--criteria") ?? fileURLToPath(new URL("../../jev/criteria.v1.json", import.meta.url))));
  const key = () => { const raw = env.SERAI_JEV_EVAL_KEY; check(typeof raw === "string" && /^[a-f0-9]{64}$/i.test(raw), "evaluation requires operator-held SERAI_JEV_EVAL_KEY (64 hex characters)"); return Buffer.from(raw, "hex"); };
  if (command === "sources") return read(fileURLToPath(new URL("../../jev/labels.v1.json", import.meta.url)));
  if (command === "starter") { const data = starter(workspaceId); write(get("out"), data); return { items: data.length, groups: new Set(data.map(s => s.groupId)).size, labels: "agent; not human gold" }; }
  if (command === "j6-export" || command === "bench-drafts") {
    const native = await import(new URL("./native.js", import.meta.url).href) as {
      exportBenchDrafts(directory: string, workspaceId: string): unknown;
      exportJ6(rows: readonly unknown[], workspaceId: string): unknown;
    };
    const data = command === "bench-drafts" ? native.exportBenchDrafts(get("input"), workspaceId) : native.exportJ6(read(get("input")) as readonly unknown[], workspaceId);
    write(get("out"), data); return { stored: get("out"), measurementOnly: true };
  }
  if (command === "analyse") {
    const stored = readJournal(get("input"), workspaceId); check(stored.plan.split !== "heldout", "heldout: use the operator-only encrypted report command");
    const artifacts = options.has("--calibration") ? [read(get("calibration")) as ValidatedCalibration] : [];
    const report = analyse(stored, spec, artifacts); if (options.has("--out")) write(get("out"), report); return report;
  }
  if (command === "calibrate") {
    const training = read(get("input")) as CalRow[], validation = read(get("validation")) as CalRow[];
    check(Array.isArray(training) && Array.isArray(validation) && training.length > 0, "calibrate: nonempty probability row arrays required");
    const first = training[0]!; check(first.workspaceId === workspaceId, "calibrate: workspace mismatch");
    const map = fitCalibration(training, { workspaceId, model: first.model, primitive: first.primitive, event: first.event,
      wordingHash: first.wordingHash, questionHash: options.get("--question-hash") ?? null });
    const result = validateCalibration(map, validation, Number(options.get("--seed") ?? 43), spec.alpha); write(get("out"), result); return { calibrationId: result.id, groups: map.trainingGroups.length };
  }
  if (command === "seal") {
    const data = read(get("input")); check(Array.isArray(data), "seal: scenario array required");
    const result = seal(workspaceId, data.map(s => readScenario(s, workspaceId)), key()); write(get("out"), result); return { commitment: result.commitment, items: data.length };
  }
  if (command === "freeze") {
    const stored = readJournal(get("input"), workspaceId);
    const result = freezeRecipe(stored, spec, { family: get("family") as Family, shape: get("shape") as Primitive,
      language: get("language") as "en" | "tr", threshold: Number(get("threshold")),
      calibrationId: options.get("--calibration-id") ?? null, heldoutCommitment: get("commitment") }, new Date().toISOString());
    write(get("out"), result); return result;
  }
  if (command === "evaluate") {
    const recipe = read(get("recipe")) as Recipe; check(recipe.workspaceId === workspaceId, "evaluate: workspace mismatch");
    return evaluateSealed({ enabled, sealed: read(get("input")) as SealedSet, recipe, spec, key: key(), claimDirectory: text(env.SERAI_JEV_EVAL_STATE_DIR, "operator-held SERAI_JEV_EVAL_STATE_DIR"), output: get("out"),
      createdAt: new Date().toISOString(), seed: Number(options.get("--seed") ?? 43), allowRealData: options.has("--allow-real-data"),
      onEstimate: budget => console.error(JSON.stringify({ estimate: budget })),
      mode: options.has("--fake") ? "fake" : "live", createTransport: () => options.has("--fake") ? fakeTransport : liveTransport(() => env.TYPESAFE_API_KEY) });
  }
  if (command === "report-heldout") {
    const report = analyse(readEvaluation(get("input"), workspaceId, key()), spec);
    // Only aggregate feedback leaves the evaluator. Raw answers remain encrypted and replayable by the operator.
    return { runId: report.runId, specHash: report.specHash, registeredSpec: report.registeredSpec, warnings: report.warnings, families: report.families, languages: report.languages, latency: report.latency };
  }
  if (command === "shadow") {
    const batch = object(read(get("input")), "shadow batch");
    const recipe = read(get("recipe")) as Recipe; check(recipe.workspaceId === workspaceId, "shadow: workspace mismatch");
    return compareShadow(batch.run as Run, batch.sidecars as ShadowSidecar[], spec, recipe, options.has("--calibration") ? read(get("calibration")) as ValidatedCalibration : undefined);
  }
  check(["dry-run", "fake", "live"].includes(command), "CLI: unknown command");
  const source = options.has("--input") ? read(get("input")) : starter(workspaceId); check(Array.isArray(source), "input: scenario array required");
  const plan = buildPlan(source, spec, { workspaceId, codeVersion: options.get("--code-version") ?? text(env.SERAI_COMMIT, "--code-version or SERAI_COMMIT"),
    tuningVersion: get("tuning-version"), seed: Number(options.get("--seed") ?? 43), split: (options.get("--split") ?? "development") as Split,
    allowRealData: options.has("--allow-real-data"), ...(options.has("--wording") ? { wording: read(get("wording")) as Parameters<typeof buildPlan>[2]["wording"] } : {}), createdAt: new Date().toISOString() });
  const budget = estimate(plan, spec); if (command === "dry-run") return budget;
  // Print the estimate before constructing the client or reading its key.
  console.error(JSON.stringify({ estimate: budget }));
  const result = await runToFile(get("out"), { enabled, mode: command as "fake" | "live", plan, spec,
    createTransport: () => command === "fake" ? fakeTransport : liveTransport(() => env.TYPESAFE_API_KEY) });
  return "draws" in result ? { runId: result.runId, attempts: result.draws.length, mode: result.mode } : result;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
    console.error(error instanceof Error ? error.message : "Jev measurement failed"); process.exitCode = 1;
  });
}
