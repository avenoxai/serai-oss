import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore, type OpenHandoffResult } from "@serai/core";
import { resolveHarnessHookOutput } from "../src/harness-hook-core.js";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import { handleHandoffsCommand } from "../src/handlers/handoffs.js";
import { cliDispatchHydrationOptionsForLabel, isMachineOutputRequested } from "../src/dispatch/helpers.js";
import { cliRoot, cliEntry } from "./cli-subprocess-helpers.js";

function namedFunctionSource(source: string, name: string): string {
  const sourceFile = ts.createSourceFile(`${name}.ts`, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let match: ts.FunctionDeclaration | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) match = node;
    if (!match) ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return match?.getText(sourceFile) ?? "";
}

describe("hub CLI", () => {
  describe("runtime store source wiring", () => {
    // `source` is the WHOLE cli source tree (entry + any extracted sibling modules), so these
    // wiring assertions pin the invariant "this wiring exists in the cli source" rather than a
    // physical file location — they survive the god-file split of src/index.ts into siblings.
    // `indexSource` stays the entry file only, for the few assertions that test ordering/adjacency
    // WITHIN the entrypoint (which is where the command dispatch lives).
    let source = "";
    let indexSource = "";
    let harnessHookCoreSource = "";
    let sessionHandlerSource = "";
    beforeAll(() => {
      indexSource = readFileSync(cliEntry, "utf8");
      const srcRoot = resolve(cliRoot, "src");
      harnessHookCoreSource = readFileSync(resolve(srcRoot, "harness-hook-core.ts"), "utf8");
      sessionHandlerSource = readFileSync(resolve(srcRoot, "handlers", "session.ts"), "utf8");
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.name.endsWith(".ts")) files.push(full);
        }
      };
      walk(srcRoot);
      source = files.sort().map((file) => readFileSync(file, "utf8")).join("\n");
    });

    it("uses the hydrated runtime store for manual readback surfaces", () => {
      expect(source).toContain("tools: listToolsForContext(runtimeStore.snapshot(), {");
      // The handoff listing reads one hydrated snapshot for both the rows and the viewer's role.
      expect(source).toContain("const dataset = runtimeStore.snapshot();");
      expect(source).toContain("handoffs: dataset.handoffs.filter");
      expect(source).toContain("approvals: runtimeStore.snapshot().approvals.filter");
      expect(source).toContain("receipts: runtimeStore.snapshot().receipts.filter");
      // review-14d: `hub hooks` binds `--since` at the source (readHooksTargeted) and only falls
      // back to filtering the hydrated snapshot when the store has no targeted read.
      expect(source).toContain("runtimeStore.readHooksTargeted({ workspaceId, projectId, since: input.since })");
      expect(source).toContain("snapshot.hookEvents.filter((item) => item.workspaceId === workspaceId");
      expect(source).toContain("timeline: await getRunTimelineForRead(runtimeStore, pageInput)");
    });

    it("attaches process hydration degradation before the read-timing command filter", () => {
      const timingBlock = indexSource.match(
        /function attachReadTimings[\s\S]*?function refreshContextFrameWireDiagnostics/
      )?.[0] ?? "";
      const attachIndex = timingBlock.indexOf("attachCliHydrationDegradedEnvelope");
      const readFilterIndex = timingBlock.indexOf("!isReadTimingCommand");

      expect(attachIndex).toBeGreaterThanOrEqual(0);
      expect(readFilterIndex).toBeGreaterThan(attachIndex);
      expect(indexSource).toContain("getDatasetHydrationDiagnostics(runtimeStoreExtras.snapshot())?.tables");
    });

    it("decorates every structured JSON problem through the hydration-aware renderer", () => {
      const rendererBlock = indexSource.match(
        /function renderCliProblem\([\s\S]*?function attachReadTimings/
      )?.[0] ?? "";

      expect(rendererBlock).toContain("decorateJsonPayload");
      expect(rendererBlock).toContain("attachCliHydrationDegradedEnvelope(payload, hydrationDegradedEnvelope())");
      expect(indexSource.match(/renderBaseCliProblem\(/g)).toHaveLength(1);
    });

    it("routes document oversight commands through the runtime store", () => {
      const searchBlock = source.match(/case "document-search":[\s\S]*?\}\);/)?.[0] ?? "";
      expect(searchBlock).toContain("runtimeStore.searchDocumentsSemantic({");
      expect(searchBlock).toContain("projectDocumentSearchResultForAgent(");
      expect(searchBlock).toContain("}), query, Boolean(flags.verbose))");
      const reindexBlock = source.match(/case "document-reindex":[\s\S]*?runtimeStore\.ensureDocumentEmbeddings\([\s\S]*?\}\);/)?.[0] ?? "";
      expect(reindexBlock).toContain("runtimeStore.ensureDocumentEmbeddings");
      expect(reindexBlock).toContain("maxTokens: flags.maxTokens");
      const moveBlock = source.match(/case "document-move":[\s\S]*?runtimeStore\.moveDocument\([\s\S]*?\}\);/)?.[0] ?? "";
      expect(moveBlock).toContain("runtimeStore.moveDocument({");
      expect(source).toContain('"document-compile"');
      expect(source).toContain("buildCompiledContextSourceDocumentInput({");
      const backlinksBlock = source.match(/case "document-backlinks":[\s\S]*?\}\);/)?.[0] ?? "";
      expect(backlinksBlock).toContain("runtimeStore.getDocumentBacklinks({");
      const provenanceBlock = source.match(/case "document-provenance":[\s\S]*?\}\);/)?.[0] ?? "";
      expect(provenanceBlock).toContain("runtimeStore.getDocumentProvenance({");
      const graphBlock = source.match(/case "document-graph":[\s\S]*?\}\);/)?.[0] ?? "";
      expect(graphBlock).toContain("runtimeStore.buildDocumentGraph({");
    });

    it("wires boot context builds through the opt-out external-memory wrapper", () => {
      expect(source).toContain("noExternalMemory");
      // bench B2: boot builds also thread the bench-trace collector through the wrapper.
      expect(source).toMatch(/buildContextWithExternalMemory\(bundleInput, benchCollector(?:,|\))/);
      // ctx-audit-v1 P2: the assemble-with-mem0 sequence moved to the shared core orchestrator
      // (buildHostContextBundle). The CLI wrapper now just injects the host-owned pieces — the
      // store snapshot/hydrate/persist, the network fetch, and the local-vector scorer resolved
      // through the (re-exported) core helper. The CLI does NOT prefer the internal arm without a
      // credential (it keeps ranking off the mirrored vector cache via the live-search skip path).
      expect(source).toContain("buildHostContextBundle(");
      expect(source).toContain('from "./embedding-rank.js"');
      expect(source).toContain("resolveLocalVectorScorerFactory({");
      expect(source).not.toContain("preferInternalRetrievalWithoutCredential");
    });

    it("does not route CLI commands back to the static demo dataset", () => {
      // Post god-file split, the single legitimate `demoDataset` reference (the runtime
      // seed) lives in runtime-store.ts; the command-dispatch entrypoint (index.ts) must
      // never fall back to the static dataset. Asserting the whole entry file keeps this
      // non-vacuous regardless of where the `createRuntimeStore(runtimeSeed)` marker sits
      // (the old `indexSource.split(marker)[1]` form would pass vacuously once the marker
      // moved out of index.ts).
      expect(indexSource).not.toContain("demoDataset");
      // And the seed itself still wires the demo dataset somewhere in the cli source tree,
      // so the invariant is "dispatch is clean", not "demoDataset was deleted".
      expect(source).toContain("demoDataset");
    });

    it("keeps the extracted cli sibling modules free of back-edges into the self-executing entrypoint", () => {
      // index.ts runs the oclif command at module load (`Hub.run(...)` boot). Any sibling that
      // imported from it would re-trigger that execution at import time AND form an import cycle.
      // The god-file split pushed shared helpers OUT to siblings, so the dependency must stay
      // strictly one-way (index.ts -> sibling, never the reverse). This guard fails closed if a
      // future edit reintroduces a sibling -> index back-edge.
      const siblings = [
        "cli-enums.ts",
        "cli-validators.ts",
        "runtime-store.ts",
        "connect-config.ts",
        "repo-binding-init.ts",
        "handlers/acp.ts",
        "handlers/admin.ts",
        "handlers/bench.ts",
        "handlers/coach.ts",
        "handlers/context-stats.ts",
        "handlers/crew.ts",
        "handlers/delegation.ts",
        "handlers/documents.ts",
        "handlers/encryption.ts",
        "handlers/extensions.ts",
        "handlers/goals.ts",
        "handlers/governance.ts",
        "handlers/harness-report.ts",
        "handlers/harness-version.ts",
        "handlers/handoffs.ts",
        "handlers/harness-profile-mode.ts",
        "handlers/hooks.ts",
        "handlers/identity.ts",
        "handlers/members.ts",
        "handlers/mem0.ts",
        "handlers/mode.ts",
        "handlers/onboard.ts",
        "handlers/recipes.ts",
        "handlers/runs.ts",
        "handlers/scratchpad.ts",
        "handlers/secret.ts",
        "handlers/session.ts",
        "handlers/skills.ts",
        "handlers/skills/context.ts",
        "handlers/skills/authoring.ts",
        "handlers/skills/consumption.ts",
        "handlers/skills/forge.ts",
        "handlers/skills/maintenance.ts",
        "handlers/sharing.ts",
        "handlers/sync.ts",
        "handlers/templates.ts",
        "handlers/triggers.ts",
        "handlers/vault.ts"
      ];
      for (const name of siblings) {
        const file = resolve(cliRoot, "src", name);
        const text = readFileSync(file, "utf8");
        expect(text, `${name} must not import from the entrypoint`).not.toMatch(
          /from\s+["']\.\/index(?:\.js)?["']/
        );
        // Resolve every relative specifier against the importing file's own directory, so a
        // handler (`../index.js`) or a nested handler module (`../../index.js`) is held to the
        // same rule as a top-level sibling — the literal `./index` pattern above cannot see them.
        for (const [, specifier] of text.matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
          const target = resolve(file, "..", specifier!.replace(/\.js$/, ".ts"));
          expect(target, `${name} must not import from the entrypoint (${specifier})`).not.toBe(cliEntry);
        }
      }
      // cli-validators may depend on cli-enums (one-way), but enums must stay a pure leaf.
      const enums = readFileSync(resolve(cliRoot, "src", "cli-enums.ts"), "utf8");
      expect(enums).not.toMatch(/from\s+["']\.\/cli-validators(?:\.js)?["']/);
    });

    it("wires the dispatch entrypoint to every extracted sibling module", () => {
      // The split is only safe if index.ts actually pulls the moved symbols back in; a dropped
      // import would surface as a typecheck failure, but this pins the wiring explicitly so the
      // four-module decomposition cannot silently collapse back into the entrypoint.
      expect(indexSource).toContain('from "./runtime-store.js"');
      expect(indexSource).toContain('from "./cli-validators.js"');
      expect(indexSource).toContain('from "./cli-enums.js"');
      expect(indexSource).toContain('from "./connect-config.js"');
    });

    it("evaluates hook commands against hydrated runtime state", () => {
      const hookBlock = indexSource.match(/case "hook-start":[\s\S]*?case "encryption":/)?.[0] ?? "";
      expect(hookBlock).not.toBe("");
      // The manual hook path snapshots once, plans against that snapshot, attaches the
      // invocation-owned tuning to the input, and passes the SAME plan into evaluation.
      // This structural contract survives local variable formatting while failing if the
      // evaluator ever falls back to an unplanned or pre-hydration input.
      const snapshotIndex = hookBlock.indexOf("const hookSnapshot = runtimeStore.snapshot();");
      const planIndex = hookBlock.indexOf("planHookEvaluation(hookSnapshot, hookEvaluationInput)");
      const tuningIndex = hookBlock.indexOf("const tunedHookInput = executionTuning");
      const evaluateIndex = hookBlock.indexOf("evaluation = await evaluateHookWithExternalAntiPatterns(");
      expect(snapshotIndex).toBeGreaterThan(-1);
      expect(planIndex).toBeGreaterThan(snapshotIndex);
      expect(tuningIndex).toBeGreaterThan(planIndex);
      expect(evaluateIndex).toBeGreaterThan(tuningIndex);
      expect(hookBlock.slice(evaluateIndex, evaluateIndex + 500)).toMatch(
        /evaluateHookWithExternalAntiPatterns\(\s*tunedHookInput,\s*benchCollector,\s*\{[\s\S]*?plan:\s*executionPlan/
      );
      expect(hookBlock).toContain("enqueueFailureSearchSignatureBestEffort(tunedHookInput");
      // Legacy oclif enqueue must pass the resolved project root as the startDir so the
      // failure-search signature lands under <projectRoot>/.serai/cache (resolveSeraiCacheDir)
      // and not under process.cwd(); a dropped second arg silently regresses to cwd. Mirrors
      // the slim-hook path (harness-hook-core.ts), minus the payload.cwd the oclif path lacks.
      expect(hookBlock).toContain(
        "enqueueFailureSearchSignatureBestEffort(tunedHookInput, flags.projectRoot ? String(flags.projectRoot) : process.cwd())"
      );
      expect(indexSource).toContain("async function evaluateHookWithExternalAntiPatterns");
      expect(indexSource.match(/async function evaluateHookWithExternalAntiPatterns[\s\S]*?\n\}/)?.[0]).toContain("runtimeStore.snapshot()");
      expect(hookBlock).toContain("persistHookEvaluationOnHostStore({");
      expect(hookBlock).toContain("context: _context");
      expect(hookBlock).toContain("materializeWarRoom: true");
      expect(hookBlock).toContain("onSkillForgeObservation: (observation) => this.persistSkillForgeObservation(observation)");
      expect(hookBlock).toContain("onSkillReflectionLane: await loadSkillReflectionHandler(evaluation)");
      expect(hookBlock).not.toContain("evaluateHookEvent(demoDataset");
    });

    it("materializes war-room descriptors from harness shortcut persistence", () => {
      const persistEvaluationBlock = indexSource.match(/private async persistEvaluation\(evaluation: HookEvaluation\)[\s\S]*?\n  \}/)?.[0] ?? "";
      expect(persistEvaluationBlock).toContain("persistHookEvaluationOnHostStore({");
      expect(persistEvaluationBlock).toContain("materializeWarRoom: true");
      expect(persistEvaluationBlock).toContain("onSkillReflectionLane: await loadSkillReflectionHandler(evaluation)");
    });

    it("shares one observation-to-cluster persistence helper across explicit and installed hooks", () => {
      const hookCoreSource = readFileSync(resolve(cliRoot, "src", "harness-hook-core.ts"), "utf8");
      const helperBlock = hookCoreSource.match(/export function persistSkillForgeObservationOnStore[\s\S]*?\n\}/)?.[0] ?? "";
      const installedHookBlock = hookCoreSource.match(/export function persistEvaluation\([\s\S]*?\n\}/)?.[0] ?? "";
      const explicitCliBlock = indexSource.match(/private persistSkillForgeObservation\([\s\S]*?\n  \}/)?.[0] ?? "";

      expect(helperBlock).toContain("store.appendSkillForgeObservation(observation);");
      expect(helperBlock).toMatch(/dataset:\s*store\.snapshot\(\)/);
      expect(helperBlock).toContain("store.appendSkillForgeCluster(cluster)");
      expect(installedHookBlock).toContain(
        "onSkillForgeObservation: (observation) => persistSkillForgeObservationOnStore(store, observation)"
      );
      expect(explicitCliBlock).toContain("persistSkillForgeObservationOnStore(runtimeStore, observation);");
      expect(explicitCliBlock).not.toContain("appendSkillForgeObservation");
      expect(explicitCliBlock).not.toContain("aggregateSkillForgeObservations");
    });

    it("routes offline hub-unreachable through the core posture layer while preserving fail-closed behavior", () => {
      const classifierBody = source.match(/async function classifyHarnessPreToolDecision[\s\S]*?async function resolveHarnessPreTool/)?.[0] ?? "";
      expect(classifierBody).not.toBe("");
      // The needs-dataset + hub-unreachable branch defers to the single core posture
      // function (applyEnforcementPosture) rather than inlining a decision, while the
      // core invariant remains fail-closed when the hub cannot authorize a catalog tool.
      expect(classifierBody).toContain("applyEnforcementPosture(harnessUnreachableDecision(toolName)");
      // It still must never inline a hard-coded fail-open allow for the category.
      expect(classifierBody).not.toMatch(/permission:\s*"allow"[\s\S]*?category:\s*"hub-unreachable"/);
    });

    it("resolves harness hooks through the harness-owned authenticated scope path", () => {
      const harnessHookIndex = indexSource.indexOf("await this.runHarnessHook(commandVariant, effectiveFlags);");
      const warmupHydrateIndex = indexSource.indexOf("{ workspaceId: String(effectiveFlags.workspace), projectId: initialProjectId }");
      expect(harnessHookIndex).toBeGreaterThan(-1);
      expect(warmupHydrateIndex).toBeGreaterThan(-1);
      expect(harnessHookIndex).toBeLessThan(warmupHydrateIndex);
      expect(indexSource).toContain("private async resolveAuthenticatedScope(");
      // Both consumers route through the shared scope resolver with an explicit facet
      // diet: dispatch() with the command's hydration sections, runHarnessHook with the
      // event's facet diet + best-effort hydration (hub outage degrades to the
      // hub-unreachable decision path). No caller may hit the resolver without a diet.
      // Warm-up hydrate and dispatch() both route through cliDispatchHydrationOptions, which carries the
      // command's facet diet, transient-degrade contract, and machine-output quiet predicate.
      // Non-essential facet failures degrade instead of bricking session-start (dogfood A1), while
      // `--json` hydration never contaminates the machine-readable response with truncation warnings.
      // The helper's contract is pinned below; here we pin both call sites.
      expect(indexSource).toContain("machineOutput: isMachineOutputRequested(effectiveFlags)");
      expect(indexSource).toContain("const hydrationCommand = mutationCommandFor(command, this.argv);");
      expect(indexSource).toContain("cliDispatchHydrationOptionsForLabel(hydrationCommand, {");
      // dispatch() builds the command's hydration options (event name + machine-output quiet predicate) and hands
      // exactly those options to the authenticated scope resolver. Whitespace-tolerant and anchored to the dispatch()
      // body since #132 (621bdff39) extracted the options into `hydrationOptions`, so a copy elsewhere cannot satisfy it.
      const dispatchBody = indexSource.match(/private async dispatch\(command: string, flags: Record<string, unknown>\)[\s\S]*?\n  \}/)?.[0] ?? "";
      expect(dispatchBody).not.toBe("");
      expect(dispatchBody).toContain("const machineOutput = isMachineOutputRequested(flags);");
      // PR #987 threads lifecycle metadata alongside the trusted command declaration.
      // Keep the exact call-site shape so an unrelated occurrence cannot satisfy this pin.
      expect(dispatchBody).toMatch(
        /const hydrationOptions = cliDispatchHydrationOptionsForLabel\(hydrationCommand,\s*\{\s*eventName:\s*hydrationEventNameForCliCommand\(hydrationCommand,\s*flags\),\s*lifecycle:\s*typeof flags\.lifecycle === "string" \? flags\.lifecycle : undefined,\s*machineOutput\b/
      );
      expect(dispatchBody).toMatch(/await this\.resolveAuthenticatedScope\(\s*command,\s*flags,(?:\s*\/\/[^\n]*)*\s*hydrationOptions\s*\)/);
      expect(source.match(/await resolveAuthenticatedScope\(store, command, effectiveFlags, \{/g)).toHaveLength(1);
      expect(indexSource.match(/await this\.resolveAuthenticatedScope\(command, flags\)/g)).toBeNull();
      expect(indexSource).toContain("sections: harnessRefreshSections(eventName)");
      expect(indexSource).toContain("bestEffort: true");
    });

    it("keeps quiet degradation tied to machine output, not to the hydration deadline", () => {
      // W-36-16 gave every READ-SHAPED verb the default hydration deadline, so `doctor` now
      // carries one where it previously had none. The invariant this case exists for is the
      // DECOUPLING — quiet degradation must follow machine output and the explicitly-budgeted
      // read verbs, never "has a budget" — and universalizing the deadline makes that separation
      // load-bearing rather than incidental: a human `hub doctor` is bounded AND still warns.
      expect(isMachineOutputRequested({ json: true })).toBe(true);
      expect(isMachineOutputRequested({ json: false })).toBe(false);
      expect(isMachineOutputRequested({ json: "true" })).toBe(false);

      const humanDoctor = cliDispatchHydrationOptionsForLabel("doctor");
      expect(humanDoctor.quietDegrade).toBeUndefined();
      expect(humanDoctor.hydrationBudgetMs).toBe(8_000);

      const machineDoctor = cliDispatchHydrationOptionsForLabel("doctor", { machineOutput: true });
      expect(machineDoctor.quietDegrade).toBe(true);
      expect(machineDoctor.hydrationBudgetMs).toBe(8_000);

      // A write-shaped verb stays unbounded and loud on both surfaces except for machine output.
      const humanWrite = cliDispatchHydrationOptionsForLabel("document-create");
      expect(humanWrite.quietDegrade).toBeUndefined();
      expect(humanWrite.hydrationBudgetMs).toBeUndefined();

      const budgetedMachineRead = cliDispatchHydrationOptionsForLabel("context-frame", { machineOutput: true });
      expect(budgetedMachineRead.quietDegrade).toBe(true);
      expect(budgetedMachineRead.hydrationBudgetMs).toBeGreaterThan(0);

      const doctorRoundTripBlock = indexSource.match(
        /private async withDoctorHubRoundTrip\([\s\S]*?(?=\n  private async hubDoctorCheck\()/
      )?.[0] ?? "";
      expect(doctorRoundTripBlock).not.toBe("");
      // The executable deep path owns one planning-helper call and one injected runtime
      // hydrate callback. A second helper call or a direct doctor-diet refresh breaks this
      // shape instead of being masked by comment text.
      expect(doctorRoundTripBlock.match(/await hydrateDoctorStoreForPlan\(/g)).toHaveLength(1);
      expect(doctorRoundTripBlock.match(/hydrateRuntimeStore\(scope,/g)).toHaveLength(1);
      expect(doctorRoundTripBlock).not.toContain('sections: hydrationSectionsForCliCommand("doctor")');
      expect(indexSource).toContain("...(hydration?.quietDegrade ? { quietDegrade: true } : {})");
    });

    it("hydrates active harness profiles before final PreToolUse wire classification", () => {
      const classifierBody = namedFunctionSource(harnessHookCoreSource, "classifyHarnessPreToolDecision");
      // The classifier hydrate is facet-scoped: PreToolUse fires per governed tool
      // call and must not re-pull the knowledge/execution corpus each time. The
      // scope resolver may have hydrated already (ctx.hydrated) — same diet.
      expect(classifierBody).toContain(
        'await hydrate(store, { workspaceId, projectId }, { sections: harnessRefreshSections("PreToolUse") });'
      );
      expect(classifierBody).toContain("let hydrated = ctx.hydrated === true;");
      expect(classifierBody).toContain("const profile = findHarnessProfile(snapshot, input);");
      // Expired-mode rebind (modes B1): a lapsed time-boxed mode's advisory posture must be
      // rebound to binding BEFORE the --enforcement flag override is applied on top.
      expect(classifierBody).toContain("const effective = effectiveModeEnforcement(snapshot, { workspaceId, projectId, surface });");
      const baseConfigDecl = classifierBody.match(/const baseConfig = \{[\s\S]*?\n {4}\};/)?.[0] ?? "";
      expect(baseConfigDecl).toContain("...harnessEnforcementConfig(profile, { mode: userDefaultMode })");
      expect(baseConfigDecl).toContain("hostCommandProfiles");
      // The secure loader collapses "process gate off" and "secure config unreadable" into the
      // same undefined. Only this layer can tell them apart, so it must thread the runtime state
      // or core labels every capability gap with a guess.
      expect(baseConfigDecl).toContain("hostCommandRuntime");
      expect(classifierBody).toContain(
        "effective.expiredOut && effective.enforcement ? { ...baseConfig, mode: effective.enforcement } : baseConfig"
      );
      const snapshotIndex = classifierBody.indexOf("const snapshot = store.snapshot();");
      const profileIndex = classifierBody.indexOf("const profile = findHarnessProfile(snapshot, input);");
      const configIndex = classifierBody.indexOf("const config = withIdentitySafetyFloor(", profileIndex);
      const classifyIndex = classifierBody.indexOf("classifyHarnessPreTool(", configIndex);
      const authorityIndex = classifierBody.lastIndexOf("decisionWithAuthority(", classifyIndex);
      expect(snapshotIndex).toBeGreaterThan(classifierBody.indexOf("await hydrate(store"));
      expect(profileIndex).toBeGreaterThan(snapshotIndex);
      expect(configIndex).toBeGreaterThan(profileIndex);
      expect(classifyIndex).toBeGreaterThan(configIndex);
      expect(authorityIndex).toBeGreaterThan(configIndex);
      expect(classifierBody.slice(authorityIndex, classifyIndex + 320)).toMatch(
        /decisionWithAuthority\(\s*store,\s*classifyHarnessPreTool\(\s*snapshot,\s*tunedInput,\s*config,\s*\{\s*plan/
      );
    });

    it("fails closed when agent enrollment resolution errors before connect can mint a replacement", () => {
      const enrollmentBlock = indexSource.match(/private async ensureAgentEnrollment[\s\S]*?private async runHubDisconnect/)?.[0] ?? "";
      const resolveErrorIndex = enrollmentBlock.indexOf("let resolveError: unknown;");
      const failClosedIndex = enrollmentBlock.indexOf("Could not resolve the existing Serai agent token; refusing to mint a replacement identity.");
      const freshEnrollIndex = enrollmentBlock.indexOf("// Fresh enrollment");
      expect(resolveErrorIndex).toBeGreaterThan(-1);
      expect(failClosedIndex).toBeGreaterThan(resolveErrorIndex);
      expect(failClosedIndex).toBeLessThan(freshEnrollIndex);
      expect(enrollmentBlock).not.toContain("} catch {\n        resolved = null;");
    });

    it("routes unexpected hook faults through the error renderer and keeps binding mode closed", async () => {
      const hookBlock = namedFunctionSource(harnessHookCoreSource, "resolveHarnessHookOutput");
      expect(hookBlock).toContain("renderHarnessInternalError(command, surface, error, advisory)");
      const homeDir = mkdtempSync(join(tmpdir(), "serai-hook-binding-fault-"));
      try {
        const store = new InMemoryHubStore(createDemoDataset());
        const out = await resolveHarnessHookOutput(store, {
          command: "hook-pretool",
          surface: "codex",
          scope: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", hydrated: true },
          payload: parseHarnessHookPayload(JSON.stringify({ tool_name: "Bash", tool_input: { command: "pwd" } })),
          flags: { enforcement: "invalid-posture", homeDir, projectRoot: homeDir }
        });
        expect(out.exitCode).toBe(2);
        expect(`${out.stdout} ${out.stderr}`).toContain("Serai harness internal error");
        expect(`${out.stdout} ${out.stderr}`).not.toContain("YOLO mode active");
      } finally {
        rmSync(homeDir, { recursive: true, force: true });
      }
    });

    it("persists Skill Forge evaluation artifacts through the runtime store", () => {
      // The `skill-forge` verb body lives in handlers/skills/forge.ts (A-CLI-05); its next sibling
      // verb bounds the block exactly as the next `case` label did inside the old single switch.
      const block = source.match(/export async function runSkillForge\([\s\S]*?export async function runSkillForgeAggregate\(/)?.[0] ?? "";
      expect(block).toContain("persistSkillForgeEvaluation(evaluateSkillForge({");
      expect(block).toContain("const snapshot = runtimeStore.snapshot()");
      expect(block).toContain("dataset: snapshot");
      expect(block).toContain("await prepareSkillForgeEmbeddings({");
      expect(block).toContain("cachePreparedSkillEmbeddings(skills, prepared)");
      expect(source).toContain("persistSkillForgeEvaluationOnHostStore(runtimeStore, result)");
      expect(source).toContain("runtimeStore.appendSkillCandidate");
    });

    it("validates invoke-tool executor backend overrides through the locked backend list", () => {
      expect(source).toContain("function assertToolExecutorBackend(value: string): ToolExecutorBackend");
      expect(source).toContain("executorBackend: flags.executorBackend ? assertToolExecutorBackend(String(flags.executorBackend)) : undefined");
    });

    it("routes catalog-gated convenience commands through governed hub invocation", () => {
      expect(source).toContain("const invokeGovernedCliTool = async");
      expect(source).toContain('invokeGovernedCliTool("hub.record_resource_version"');
      expect(source).toContain('invokeGovernedCliTool("hub.create_soul_profile"');
      expect(source).toContain('invokeGovernedCliTool("hub.record_soul_event"');
      expect(source).toContain('invokeGovernedCliTool("hub.record_memory"');
      expect(source).toContain('invokeGovernedCliTool("hub.decrypt_payload"');
      expect(source).not.toContain("runtimeStore.createResourceVersion({");
      expect(source).not.toContain("runtimeStore.createSoulProfile({");
      expect(source).not.toContain("runtimeStore.recordSoulEvolutionEvent({");
      expect(source).not.toContain("runtimeStore.recordMemory({");
      const decryptBlock = source.match(/case "decrypt":[\s\S]*?case "connect":/)?.[0] ?? "";
      expect(decryptBlock).not.toContain("decryptPayload(");
    });

    it("threads retrieval options through the context command", () => {
      const block = source.match(/if \(command === "context"\) \{[\s\S]*?if \(command === "context-frame"\)/)?.[0] ?? "";
      expect(block).toContain("getRuntimeContext");
      expect(block).toContain("goalId: goalIdFromFlag(flags.goal)");
      expect(block).toContain("taskHint: flags.taskHint");
      expect(block).toContain("sessionIntent: sessionIntentFromFlag(flags.intent)");
      expect(block).toContain("eventName: flags.event");
      expect(block).toContain("const budget = parseRetrievalBudget(flags)");
      expect(block).toContain("forceRefresh: Boolean(flags.forceRefresh)");
      expect(source).toContain("perSourceSoftCap: flags.perSourceSoftCap");
      expect(block).toContain("const collectionLimits = parseContextCollectionLimits(flags.collectionLimits)");
    });

    it("exposes the nullable goal lens contract and maps every session/context path", () => {
      expect(source).toContain("Goal id/name to bind, or null to explicitly clear the active context lens.");
      expect((source.match(/goalId: goalIdFromFlag\((?:flags|readFlags)\.goal\)/g) ?? []).length).toBeGreaterThanOrEqual(7);
      expect(source).toContain("goalId: goalIdFromFlag(readFlags.goal)");
    });

    it("exposes --intent and threads sessionIntent through context, context-frame, and both hook paths", () => {
      expect(source).toContain("intent: Flags.string(");
      // mapped in both context-compiling commands AND the hook-* subcommand (≥3 sites).
      // sessionIntentFromFlag is the sticky-lens mapper: omitted → inherit, "" → null (clear).
      expect((source.match(/sessionIntent: sessionIntentFromFlag\(flags\.intent\)/g) ?? []).length).toBeGreaterThanOrEqual(3);
      // the harness stdin path derives intent from the payload (falling back to the flag)
      expect(source).toContain("const sessionIntent = payload.sessionIntent ?? (sessionIntentFromFlag(flags.intent)");
      // both real hook-evaluation calls forward it (the fixed connect-probe call does not);
      // they route through the P6 wrapper, which threads the input to evaluateHookEvent.
      const harnessLifecycle = namedFunctionSource(harnessHookCoreSource, "resolveHarnessLifecycle");
      const sessionHandler = namedFunctionSource(sessionHandlerSource, "handleSessionCommand");
      const manualHookBlock = indexSource.match(/case "hook-start":[\s\S]*?case "encryption":/)?.[0] ?? "";
      // W0.3: the harness twin gained the hook-evaluation options param the verb path always had,
      // so the installed hook path can hand the semantic skill-hint shortlist to the evaluator.
      expect(harnessLifecycle).toContain("sessionIntent");
      expect(harnessLifecycle).toMatch(
        /evaluateHookWithExternalAntiPatterns\(\s*store,\s*hookInput,\s*benchCollector,\s*hookEvaluationOptions/
      );
      expect(sessionHandler).toContain("sessionIntent: sessionIntentFromFlag(flags.intent)");
      expect(sessionHandler).toMatch(/evaluateHookWithExternalAntiPatterns\(\s*tunedHookInput,\s*benchCollector/);
      expect(manualHookBlock).toContain("sessionIntent: sessionIntentFromFlag(flags.intent)");
      expect(manualHookBlock).toMatch(/evaluateHookWithExternalAntiPatterns\(\s*tunedHookInput,\s*benchCollector/);
      expect([harnessLifecycle, sessionHandler, manualHookBlock].every((block) => block.includes("runId"))).toBe(true);
    });

    it("advertises the provider-aware fleet spawn template contract", () => {
      expect(indexSource).toContain(
        "Placeholders: {laneDir}, {prompt}, {provider}, {tier}, {model}."
      );
    });

    it("routes goal commands through the hydrated runtime store", () => {
      expect(source).toContain("listGoalProfilesForScope(runtimeStore.snapshot()");
      expect(source).toContain("listReadableGoalResourceLinksForScope(runtimeStore.snapshot()");
      expect(source).toContain("runtimeStore.createGoalProfile({");
      expect(source).toContain("runtimeStore.updateGoalProfile({");
      expect(source).toContain("runtimeStore.linkResourceToGoal({");
      expect(source).toContain("runtimeStore.unlinkResourceFromGoal({");
    });

    it("exposes the additive context-frame command without replacing legacy context", () => {
      expect(source).toContain('"context-frame"');
      expect(source).toContain("buildContextFrameFromBundle(bundle,");
      expect(source).toContain("knownContractHash");
      expect(source).toContain("knownFacetHashes");
      expect(source).toContain("parseKnownFacetHashes(flags.knownFacetHashes)");
      expect(source).toContain("parseContextFrameIncludes(flags.include)");
    });

    it("persists handoff context retrieval receipts through the runtime store", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
      try {
        const runtimeStore = new InMemoryHubStore(createDemoDataset());
        const before = structuredClone(runtimeStore.snapshot());
        const result = await handleHandoffsCommand({
          command: "handoff-open", flags: { task: "receipt persistence", targetActor: "agent_claude_code" },
          runtimeStore, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex"
        }) as OpenHandoffResult;
        const after = runtimeStore.snapshot();
        expect(after.handoffs.slice(before.handoffs.length)).toEqual([result.handoff]);
        expect(after.retrievalReceipts.slice(before.retrievalReceipts.length)).toEqual([result.retrievalReceipt]);
        expect(after.receipts.slice(before.receipts.length)).toEqual([result.receipt]);
        expect(result.handoff.metadata?.retrievalReceiptId).toBe(result.retrievalReceipt.id);
        expect(result.receipt).toMatchObject({ toolName: "hub_open_handoff", status: "executed" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("routes run timeline commands through the hydrated runtime store", () => {
      expect(source).toContain('"run-start"');
      expect(source).toContain('"run-event"');
      expect(source).toContain('"run-timeline"');
      expect(source).toContain('"policy-timeline"');
      expect(source).toContain('"diagnostics"');
      expect(source).toContain("runtimeStore.startRun({");
      expect(source).toContain("runtimeStore.recordRunEvent({");
      expect(source).toContain("runtimeStore.getPolicyTimeline({");
      expect(source).toContain("runtimeStore.createDiagnosticsBundle({");
      expect(source).toContain("runtimeStore.finishRun(input)");
    });

    it("defaults both workspace and project from the cwd binding file", () => {
      expect(source).toContain("function applyProjectBindingDefault(flags: Record<string, unknown>)");
      expect(source).toContain("binding.workspace && !workspaceFlagWasProvided() ? { workspace: binding.workspace } : {}");
      expect(source).toContain("!projectFlagWasProvided() ? { project: binding.project } : {}");
      // The binding carries both ids, and is written through bindInitProject so it lands only
      // after the project write is durable (repo-binding-init.test.ts pins the ordering).
      expect(source).toContain("await bindInitProject({");
      expect(source).toContain("config: { workspace: workspaceId, project: project.id, schemaVersion: 1 }");
    });

    it("keeps auth setup docs on the supported connect flow", () => {
      const docs = readFileSync(resolve(cliRoot, "../../docs/AUTH_SETUP.md"), "utf8");
      expect(docs).toContain("hub connect --surfaces codex");
      expect(docs).toContain("hub hook-pretool --surface claude-code --harness");
      expect(docs).toContain("hub session-start --surface <surface> --json");
      expect(docs).toContain("does not emit an `agent` block");
      expect(docs).toContain("normally writes `~/.serai/agent.<surface>.json`");
      expect(docs).toContain("legacy machine-level");
      expect(docs).toMatch(/set this env var explicitly only for\s+headless\/remote\s+agents/);
      expect(docs).not.toMatch(/hub enroll|hub claim-code/);
      expect(docs).not.toContain("hub status --json >/dev/null");
    });

    it("keeps generated onboarding snippets aligned with binding harness hooks", () => {
      const onboarding = readFileSync(resolve(cliRoot, "src/onboard.ts"), "utf8");
      const codexSnippet = onboarding.match(/function codexHookSnippet\(\): OnboardSnippet[\s\S]*?const CODEX_BUG_WATCH/)?.[0] ?? "";
      // SessionStart now runs --harness too, so it returns hookSpecificOutput.additionalContext
      // that Codex injects, instead of a --json receipt blob Codex ignores (dogfood-recon R9).
      expect(codexSnippet).toContain("hub session-start --surface codex --harness");
      expect(codexSnippet).toContain("hub hook-pretool --surface codex --harness");
      expect(codexSnippet).toContain("hub hook-posttool --surface codex --harness");
      expect(codexSnippet).toContain("hub hook-stop --surface codex --harness");
      expect(codexSnippet).toContain("hub hook-precompact --surface codex --harness");
      expect(codexSnippet).not.toContain("hub session-start --surface codex --json");
      expect(codexSnippet).not.toContain("hub hook-start --surface codex --json");
      expect(codexSnippet).not.toContain("hub hook-pretool --surface codex --json");
      // The snippet must mirror ALL TEN installer hooks (the old one listed six), register
      // the MCP server, pin the exact approval policy, and carry the hook-trust step — without
      // those a hand-followed manual setup leaves Codex half-wired or inert.
      expect(codexSnippet).toContain("hub hook-prompt --surface codex --harness");
      expect(codexSnippet).toContain("hub hook-permission-request --surface codex --harness");
      expect(codexSnippet).toContain("hub hook-postcompact --surface codex --harness");
      expect(codexSnippet).toContain("hub hook-subagent-start --surface codex --harness");
      expect(codexSnippet).toContain("hub hook-subagent-stop --surface codex --harness");
      expect(codexSnippet).toContain("[mcp_servers.serai]");
      expect(codexSnippet).toContain('approval_policy = "on-request"');
      expect(codexSnippet).toContain("/hooks");
    });

    it("drops the hardcoded agent/session identity defaults but keeps surface/workspace (P0.R1)", () => {
      // An omitted --actor must resolve from --surface by single-match, not
      // silently record agent_codex / session_skeleton for a non-codex session.
      expect(source).not.toContain('default: "agent_codex"');
      expect(source).not.toContain('default: "session_skeleton"');
      // The surface default is detection-first (an agent inside Claude Code is
      // attributed to claude-code, not silently to codex) with codex as the legacy
      // bare-terminal fallback. Workspace default is intentionally retained.
      // Scope the bare-codex guard to the SURFACE flag block — unrelated flags (e.g. the bench-l2
      // --adapter backend) legitimately default to "codex" and must not trip this assertion.
      const surfaceFlagBlock = source.match(/surface: Flags\.string\(\{[\s\S]*?\}\)/)?.[0] ?? "";
      expect(surfaceFlagBlock).not.toContain('default: "codex"');
      expect(source).toContain('default: async () => detectInvokingSurface() ?? "codex"');
      expect(source).toMatch(/export\s+const\s+DEFAULT_WORKSPACE_FLAG\s*=\s*"ws_demo"/);
      // Help text may come from HOOK_FLAG_SCHEMA. This identity contract pins the workspace
      // flag's default, independently of how its description is authored.
      expect(source).toMatch(
        /workspace:\s*Flags\.string\(\{[^}]*\bdefault:\s*DEFAULT_WORKSPACE_FLAG\s*\}\)/,
      );
    });

    it("resolves the actor from the surface via single-match in resolveAuthenticatedScope (P0.R1)", () => {
      expect(source).toContain("let actorId = flags.actor ? String(flags.actor) : undefined;");
      expect(source).toContain("resolveActorForSurface(runtimeStore.snapshot()");
      expect(source).toContain('code: "identity_unbound"');
    });

    it("degrades context/context-frame on an absent workspace instead of throwing (P0.R2)", () => {
      expect(source).toContain("UnknownWorkspaceError");
      expect(source).toContain("unknownWorkspacePayload");
      const block = source.match(/if \(command === "context-frame"\) \{[\s\S]*?if \(commandEquals\(command, "hook-postcompact"\)/)?.[0] ?? "";
      // The payload call may carry the "no store configured" flag (#423); the degrade itself is the invariant.
      expect(block).toMatch(/if \(error instanceof UnknownWorkspaceError\) return unknownWorkspacePayload\(error[,)]/);
    });

    it("keeps doctor reachability on a retrieval-skipped gate frame", () => {
      const block = source.match(/private async hubDoctorCheck\([\s\S]*?\n  \}/)?.[0] ?? "";
      const executableBlock = block
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      // The withDoctorHubRoundTrip source-contract above pins the shared hydrate once;
      // this per-surface method may only read that snapshot through a gate frame.
      expect(executableBlock).toContain('framePurpose: "gate"');
      expect(executableBlock).not.toContain('hydrationSectionsForCliCommand("context")');
      expect(executableBlock).not.toMatch(/\bhydrateRuntimeStore\s*\(/);
      expect(executableBlock).not.toMatch(/\bhydrationSectionsForCliCommand\s*\(/);
      expect(executableBlock).not.toMatch(/\.refresh\s*\(/);
    });
  });
});
