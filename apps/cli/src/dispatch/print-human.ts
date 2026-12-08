import { readL0DiagnosticAdmission, buildFrontendLatencyReport, CYCLE_COMPARATOR_EXIT_CODES, type BenchCorpusResult, type FrontendBenchmarkRunResult } from "@serai/bench";
import { approvalDeadlineDisplay, escapeApprovalDisplayValue, isInputBoundApprovalTool, readMirrorSnapshotStaleFacets, sha256, verifiedBoundInput, buildLatencyReport, type ApprovalRequest, type DelegationMessage, type HubHealthAxisName, type HubHealthProjection, type SkillAdoptionReadout, type ToolCallReceipt } from "@serai/core";
import { recipeOutputRoute, serializeJsonPayload } from "../output-scrub.js";
import type { SkillDoctorCloseoutSection } from "../handlers/skills.js";
import { printHydrationDegradeWarning } from "./honest-reads.js";
import { renderHookLatencyLines, type HookLatencyReport } from "../hook-latency.js";

// Fields added after a payload shape shipped are optional here: the --candidateOverride payload
// and older fixtures must keep rendering exactly as before.
type BenchRunPayloadLateFields = "status" | "scoredScenarioCount" | "measuredComposite" | "failures" | "verdictCounts" | "knownGaps" | "aggregateFloor";
type BenchRunPayload = Omit<BenchCorpusResult, BenchRunPayloadLateFields>
  & Partial<Pick<BenchCorpusResult, BenchRunPayloadLateFields>> & {
  rows: Array<{
    id: string;
    decision: string;
    composite: number;
    passed: boolean;
    knownGap: string | null;
    verdict?: string;
    violations: number;
  }>;
  counts: {
    scenarioCount: number;
    passedCount: number;
    failedCount: number;
    knownGapCount: number;
    violationCount: number;
  };
  corpusDir: string;
  receipt: ToolCallReceipt | null;
  receiptBlockReason?: string;
  determinism: {
    scoredAt: string;
    coreClock: "scenario.dataset.nowIso";
    note: string;
  };
};

type HubHealthHumanPayload = HubHealthProjection & {
  lastSnapshot?: {
    id?: string;
    computedAt?: string;
    age?: string;
    scoreVersion?: string;
  };
  repoBenchReward?: {
    label?: string;
    score?: number;
    floorsOk?: boolean;
    commitReady?: boolean;
    presentAxisCount?: number;
    worstAxisKey?: string | null;
    path?: string;
  };
};

type HubAdoptionHumanPayload = {
  scope?: { workspaceId?: string; projectId?: string };
  windowDays?: number;
  windowCoverage?: { source?: string };
  total?: { observedToolCalls?: number; hubRoutedCalls?: number; bypassEvents?: number; bypassRate?: number | null };
  byActorSurface?: Array<{
    actorId: string;
    surface: string;
    observedToolCalls: number;
    hubRoutedCalls: number;
    bypassEvents: number;
    bypassRate: number | null;
  }>;
  humanLines?: string[];
};

function formatHealthScore(score: number | null | undefined): string {
  return typeof score === "number" ? `${Math.round(score * 100)}%` : "null";
}

function formatAdoptionRate(value: number | null | undefined): string {
  return typeof value === "number" ? `${(value * 100).toFixed(1)}%` : "n/a";
}

// F5: render a visually-unmissable warning when the codebase-level bypass is active, so an operator
// reading doctor / status / session-start cannot miss that hooks exit silently before any hub contact
// (no policy, no approvals, no receipts). No-op when governance is in force.
function renderCodebaseBypassBanner(
  bypass: { active?: boolean; source?: string; markerPath?: string } | undefined,
  log: (line: string) => void
): void {
  if (!bypass?.active) return;
  const origin = bypass.source === "env" ? "env SERAI_BYPASS" : bypass.markerPath ?? ".serai-bypass marker";
  log("========================================================================");
  log("  !!!  GOVERNANCE BYPASSED — ungoverned session  !!!");
  log(`       source: ${origin}`);
  log("       Serai hooks exit silently in this tree before any hub contact:");
  log("       no policy, no approvals, and NO receipts are recorded.");
  log("       Remove the .serai-bypass marker (or unset SERAI_BYPASS) to restore governance.");
  log("========================================================================");
  log("");
}

type CliCommandShimHumanPayload = { managed?: boolean; repoRootClass?: string; drifted?: boolean };

type CliCommandEntryHumanPayload = {
  path?: string;
  installed?: boolean;
  resolvable?: boolean;
  resolvedPath?: string;
  /** The managed file at `path`, whatever PATH resolves. */
  shim?: CliCommandShimHumanPayload;
  /** The binary PATH resolves first, present only when it shadows `path`. */
  resolvedShim?: CliCommandShimHumanPayload;
};

type CliCommandHumanPayload = {
  localBinDir?: string;
  hub?: CliCommandEntryHumanPayload;
  hubHook?: CliCommandEntryHumanPayload;
  remediation?: string[];
};

function formatCliCommand(command: CliCommandEntryHumanPayload | undefined): string {
  // Reachability alone is not health: a shim that resolves fine can still exec a transient or
  // deleted checkout, so drift REPLACES the ok verdict rather than trailing it. A CLI whose
  // every call lands in the wrong checkout is not ok, and an operator scanning the readout
  // reads the first word.
  const running = command?.resolvedShim ?? command?.shim;
  if (command?.resolvable && running?.drifted && running.repoRootClass) {
    return `drifted (${command.resolvedPath ?? "PATH"}) — points at ${running.repoRootClass}`;
  }
  if (command?.installed && !command.resolvable && command.shim?.drifted && command.shim.repoRootClass) {
    return `installed but not on PATH (${command.path ?? "unknown path"}) — points at ${command.shim.repoRootClass}`;
  }
  // Something else on PATH shadows a drifted managed shim: what runs is fine, but the managed
  // file is still wrong, and naming only the healthy binary would hide that.
  if (command?.resolvable && command.shim?.drifted && command.shim.repoRootClass) {
    return `ok (${command.resolvedPath ?? "PATH"}) — shadowed managed shim at `
      + `${command.path ?? "unknown path"} points at ${command.shim.repoRootClass}`;
  }
  if (command?.resolvable) return `ok (${command.resolvedPath ?? "PATH"})`;
  if (command?.installed) return `installed but not on PATH (${command.path ?? "unknown path"})`;
  return `missing (${command?.path ?? "unknown path"})`;
}

function renderCliCommandStatus(
  cliCommand: CliCommandHumanPayload | undefined,
  log: (line: string) => void
): void {
  if (!cliCommand) return;
  log("\nCLI command:");
  log(`  hub: ${formatCliCommand(cliCommand.hub)}`);
  log(`  hub-hook: ${formatCliCommand(cliCommand.hubHook)}`);
  for (const item of cliCommand.remediation ?? []) log(`  fix: ${item}`);
}

type HumanLog = (line: string) => void;

/**
 * One command's human renderer. It returns true when it rendered the payload, and false to fall
 * through to the shared humanLines/JSON fallback (task:brief without a brief, task:messages without
 * messages, approvals that bind no input).
 */
type HumanRenderer = (payload: object, log: HumanLog) => boolean;

function renderWhoami(payload: object, log: HumanLog): boolean {
  const identity = payload as { actorId?: string; workspaceId?: string; projectId?: string };
  log(`actorId: ${identity.actorId ?? "unbound"}`);
  log(`workspaceId: ${identity.workspaceId ?? "unbound"}`);
  log(`projectId: ${identity.projectId ?? "global"}`);
  return true;
}

function renderSessionStart(payload: object, log: HumanLog): boolean {
  const data = payload as {
    provenance?: {
      observedMedium?: string;
      requestedSurface?: string;
      effectiveSurface?: string;
      actorId?: string;
      actorSurface?: string;
      surfaceSource?: string;
      corrected?: boolean;
    };
    identity?: { actor?: { id?: string; label?: string }; contract?: { surface?: string } };
    frame?: {
      scope?: { workspaceId: string; projectId?: string };
      contract?: { body?: { workspace?: { name?: string }; project?: { name?: string } } };
    };
    sessionStart?: { decision?: string; contextSnapshotId?: string };
    bypass?: { active?: boolean; source?: string; markerPath?: string };
  };
  const provenance = data.provenance;
  renderCodebaseBypassBanner(data.bypass, log);
  log(provenance?.corrected ? "Serai bootstrap corrected" : "Serai bootstrap");
  log("");
  log(`Runtime      ${provenance?.observedMedium ?? "unknown"}`);
  if (provenance?.corrected) log(`Requested    ${provenance.requestedSurface ?? "unknown"}`);
  log(`Recorded     ${provenance?.effectiveSurface ?? data.identity?.contract?.surface ?? "unknown"}`);
  log(`Actor        ${data.identity?.actor?.id ?? provenance?.actorId ?? "unbound"}`);
  log(`Workspace    ${data.frame?.contract?.body?.workspace?.name ?? data.frame?.scope?.workspaceId ?? "unknown"}`);
  log(`Project      ${data.frame?.contract?.body?.project?.name ?? data.frame?.scope?.projectId ?? (data.frame?.scope ? "global" : "unknown")}`);
  log(`Receipt      SessionStart ${data.sessionStart?.decision ? "recorded" : "unknown"}`);
  if (provenance?.corrected) {
    log("");
    log("Reason       Requested surface disagreed with observed runtime.");
    log("Next         Use `hub start --task \"...\"` so Serai detects the current runtime.");
  }
  return true;
}

function renderContextStats(payload: object, log: HumanLog): boolean {
  const data = payload as {
    window?: { since?: string; until?: string };
    totalInjections?: number;
    totalDocumentInjections?: number;
    distinctDocsInjected?: number;
    neverUsedInjectedDocs?: Array<{ documentId: string }>;
    usedButNeverInjectedDocs?: Array<{ documentId: string }>;
    suggestedThreshold?: { value?: number; direction?: string; reason?: string };
  };
  log(`Context stats ${data.window?.since ?? "unknown"} to ${data.window?.until ?? "unknown"}`);
  log(`injections: ${data.totalInjections ?? 0} events, ${data.totalDocumentInjections ?? 0} document pointers, ${data.distinctDocsInjected ?? 0} distinct docs`);
  log(`never-used injected docs: ${data.neverUsedInjectedDocs?.length ?? 0}`);
  log(`used but never injected docs: ${data.usedButNeverInjectedDocs?.length ?? 0}`);
  if (data.suggestedThreshold) {
    log(`suggested threshold: ${data.suggestedThreshold.value ?? "n/a"} (${data.suggestedThreshold.direction ?? "keep"})`);
    if (data.suggestedThreshold.reason) log(`reason: ${data.suggestedThreshold.reason}`);
  }
  return true;
}

function renderSyncStatus(payload: object, log: HumanLog): boolean {
  const data = payload as {
    generatedAt?: string;
    network?: string;
    health?: { verdict?: string; reasons?: string[]; counts?: { ok?: number; warn?: number; crit?: number } };
    daemon?: { pid?: number; heartbeatAgeMs?: number; heartbeatAt?: string; stale?: boolean };
    registry?: { scopeCount?: number; path?: string };
    scopes?: Array<{
      cacheDir: string;
      registryStatus?: string;
      health?: { verdict?: string; reasons?: string[] };
      snapshotAgeMs?: number;
      cyclePending?: boolean;
      lastCycleStartedAt?: string;
      lastError?: string;
      outboxDepth?: number;
      outbox?: { depth?: number; dlqCount?: number };
      drain?: { classification?: string; lastAttemptAgeMs?: number; firstBlocked?: { seq?: number; method?: string } };
      embeddingCacheAgeMs?: number;
    }>;
  };
  const reasons = data.health?.reasons?.slice(0, 3).join("; ") || "-";
  log(`sync status ${String(data.health?.verdict ?? "unknown").toUpperCase()} generatedAt=${data.generatedAt ?? "unknown"} network=${data.network ?? "unknown"} reasons=${reasons}`);
  log(`daemon pid=${data.daemon?.pid ?? "none"} stale=${data.daemon?.stale ?? "n/a"} heartbeatAgeMs=${data.daemon?.heartbeatAgeMs ?? "n/a"} heartbeatAt=${data.daemon?.heartbeatAt ?? "n/a"}`);
  log(`registry scopes=${data.registry?.scopeCount ?? 0} path=${data.registry?.path ?? "unknown"} ok=${data.health?.counts?.ok ?? 0} warn=${data.health?.counts?.warn ?? 0} crit=${data.health?.counts?.crit ?? 0}`);
  if (data.scopes?.length) {
    log("scope health registry snapshotAgeMs outboxDepth dlq drain cycle lastError cacheDir");
    for (const scope of data.scopes) {
      const cycle = scope.cyclePending ? `pending:${scope.lastCycleStartedAt ?? "unknown"}` : "idle";
      const drain = scope.drain?.firstBlocked
        ? `${scope.drain.classification ?? "blocked"}:${scope.drain.firstBlocked.method ?? "method"}#${scope.drain.firstBlocked.seq ?? "?"}`
        : scope.drain?.classification ?? "unknown";
      log(`${scope.health?.verdict ?? "unknown"} ${scope.registryStatus ?? "unknown"} ${scope.snapshotAgeMs ?? "n/a"} ${scope.outboxDepth ?? scope.outbox?.depth ?? 0} ${scope.outbox?.dlqCount ?? 0} ${drain} ${cycle} ${scope.lastError ?? "-"} ${scope.cacheDir}`);
      // REFRESH-TIMEOUT-0925 F3: facets the scope's snapshot did not refresh with the rest, read from
      // the snapshot's header probe (never the dataset). Human output only: the --json payload is a
      // frozen contract and does not carry them.
      const staleFacets = typeof scope.cacheDir === "string" ? readMirrorSnapshotStaleFacets(scope.cacheDir) : [];
      if (staleFacets.length > 0) {
        log(`  stale facets: ${[...staleFacets]
          .sort((left, right) => left.facet.localeCompare(right.facet))
          .map(({ facet, since }) => `${facet} since ${since}`)
          .join(", ")}`);
      }
    }
  }
  return true;
}

function renderCacheDoctor(payload: object, log: HumanLog): boolean {
  const data = payload as {
    generatedAt?: string;
    mode?: string;
    currentCacheDir?: string;
    health?: { verdict?: string; reasons?: string[] };
    registry?: { path?: string; beforeScopeCount?: number; afterScopeCount?: number; staleScopeCount?: number };
    fixes?: Array<{ action?: string; target?: string; applied?: boolean; reason?: string }>;
  };
  const reasons = data.health?.reasons?.slice(0, 3).join("; ") || "-";
  log(`cache doctor ${data.mode ?? "dry-run"} health=${String(data.health?.verdict ?? "unknown").toUpperCase()} generatedAt=${data.generatedAt ?? "unknown"} currentCacheDir=${data.currentCacheDir ?? "none"} reasons=${reasons}`);
  log(`registry before=${data.registry?.beforeScopeCount ?? 0} after=${data.registry?.afterScopeCount ?? 0} stale=${data.registry?.staleScopeCount ?? 0} path=${data.registry?.path ?? "unknown"}`);
  if (data.fixes?.length) {
    log("fix applied action target reason");
    for (const fix of data.fixes) {
      log(`${fix.applied ? "yes" : "no"} ${fix.action ?? "unknown"} ${fix.target ?? "unknown"} ${fix.reason ?? "-"}`);
    }
  } else {
    log("fixes none");
  }
  return true;
}

function renderBenchRun(payload: object, log: HumanLog): boolean {
  const data = payload as BenchRunPayload;
  // A corpus that scored nothing measured nothing: `composite 0 / passed true` are legacy
  // placeholders and the process exits with the insufficient-data code, so the human line must
  // not read as a pass either (W-37-1 follow-up). Payloads without a status — the
  // --candidateOverride comparator shape — keep the legacy headline byte-identical.
  const verdict = data.status === "INSUFFICIENT_COVERAGE"
    ? `insufficient coverage: ${data.scoredScenarioCount ?? 0} scored scenarios (exit ${CYCLE_COMPARATOR_EXIT_CODES["insufficient-data"]})`
    : `${data.passed ? "passed" : "failed"} composite=${data.composite.toFixed(3)}`;
  // A known gap is an expected shortfall, not a pass: say how many held their pin, and whether
  // the declared aggregate floor was met (HUBREV-P2). Absent on legacy payloads.
  const shortfalls = data.knownGaps ? ` expectedShortfalls=${data.knownGaps.expectedShortfallCount}` : "";
  const floor = data.aggregateFloor
    ? ` floor=${data.aggregateFloor.floor}${data.aggregateFloor.met ? "" : " (unmet)"}`
    : "";
  log(`bench-run ${verdict} scenarios=${data.counts.scenarioCount} knownGaps=${data.counts.knownGapCount}${shortfalls}${floor}`);
  for (const failure of data.failures ?? []) log(`red: ${failure}`);
  const withVerdict = data.rows.some((row) => row.verdict !== undefined);
  log(`id                                      decision           score  pass  gap  violations${withVerdict ? "  verdict" : ""}`);
  for (const row of data.rows) {
    const id = row.id.padEnd(38).slice(0, 38);
    const decision = row.decision.padEnd(18).slice(0, 18);
    const score = row.composite.toFixed(3).padStart(5);
    const pass = row.passed ? "yes " : "no  ";
    const gap = row.knownGap ? "yes" : "no ";
    const rowVerdict = withVerdict ? `  ${String(row.violations).padEnd(10)}  ${row.verdict ?? ""}` : `  ${row.violations}`;
    log(`${id}  ${decision}  ${score}  ${pass}  ${gap}${rowVerdict}`);
  }
  const diagnostics = readL0DiagnosticAdmission(data.diagnosticCoverage);
  log(`L0 diagnostics ${diagnostics.status} claims=${diagnostics.discriminatingClaimIds.length}/${diagnostics.expectedClaimCount} missing=${diagnostics.incompleteClaimIds.length} failed=${diagnostics.failedClaimIds.length} knownGaps=${data.diagnosticCoverage ? diagnostics.knownGapScenarioIds.length : data.counts.knownGapCount}`);
  log(`corpus quality: ${diagnostics.corpusQualityStatus}`);
  if (diagnostics.incompleteClaimIds.length) log(`unmeasured mechanisms: ${diagnostics.incompleteClaimIds.join(", ")}`);
  if (diagnostics.failedClaimIds.length) log(`failed mechanisms: ${diagnostics.failedClaimIds.join(", ")}`);
  if (diagnostics.knownGapScenarioIds.length) log(`known-gap scenarios: ${diagnostics.knownGapScenarioIds.join(", ")}`);
  log(`receipt: ${data.receipt?.id ?? data.receiptBlockReason ?? "none"}`);
  log("determinism: core context builders use process wall clock for frame timestamps");
  return true;
}

function renderSkillsAdoption(payload: object, log: HumanLog): boolean {
  const data = payload as SkillAdoptionReadout;
  const scopeLabel = `${data.scope?.workspaceId ?? "unknown"}${data.scope?.projectId ? `/${data.scope.projectId}` : ""}`;
  // The effective window rides the header and the acceptance rate rides its own window: a
  // 14-day headline computed over 2.2 days of capped `hook_events` is the exact dishonesty this
  // readout used to print (autoskill-0912 L5 §2, fourth defect).
  const requestedWindowDays = data.requestedWindowDays ?? data.windowDays;
  const effectiveWindowDays = data.effectiveWindowDays ?? requestedWindowDays;
  const effectiveWindowSuffix = data.effectiveWindowStart
    ? ` effective=${effectiveWindowDays}d from ${data.effectiveWindowStart}`
    : "";
  log(`skills-adoption window=${data.windowDays}d scope=${scopeLabel} source=${data.source} forgeBasis=${data.windowCoverage?.forgeBasis}${effectiveWindowSuffix}`);
  // Caveats print BEFORE any number, degradation first — nothing below is a clean measurement
  // while one of these is open.
  const caveats = data.caveats ?? [];
  for (const caveat of caveats) log(`! caveat [${caveat.kind}]: ${caveat.message}`);
  if (data.windowCoverage?.truncated && !caveats.some((caveat) => caveat.kind === "input-capped")) {
    // A family can saturate without shortening the window (its oldest row is still older than the
    // requested start). That is reportable but not a caveat, so the legacy line still carries it.
    log(`! evidence truncated: ${data.windowCoverage.note ?? "a feeder hit its row cap — older in-window activity is not counted"}`);
  }
  const funnel = data.funnel;
  const windowLabel = effectiveWindowDays === requestedWindowDays
    ? `over the last ${effectiveWindowDays} d`
    : `over the last ${effectiveWindowDays} d (requested ${requestedWindowDays} d)`;
  log(`funnel [${funnel.status}]: offered=${funnel.total.offered} loaded=${funnel.total.loaded} ignored=${funnel.total.ignored} undecided=${funnel.total.undecided} accept=${formatAdoptionRate(funnel.total.acceptanceRate)} ${windowLabel}`);
  for (const row of funnel.byActorSurface.slice(0, 8)) {
    log(`  ${String(row.actorId).padEnd(20)} ${row.surface.padEnd(12)} offered=${row.offered} loaded=${row.loaded} ignored=${row.ignored} accept=${formatAdoptionRate(row.acceptanceRate)}`);
  }
  if (funnel.truncatedRows > 0) log(`  ... ${funnel.truncatedRows} more actor/surface rows`);
  if (funnel.sessionlessOffers.ledger > 0 || funnel.sessionlessOffers.hookFallback > 0) {
    log(`  sessionless offers (excluded): ledger=${funnel.sessionlessOffers.ledger} hook-fallback=${funnel.sessionlessOffers.hookFallback}`);
  }
  const delivery = data.deliverySurvival;
  log(`delivery survival [${delivery.status}]: selected=${delivery.selected} delivered=${delivery.delivered} dropped=${delivery.dropped} survive=${formatAdoptionRate(delivery.survivalRate)} observedEvents=${delivery.observedEvents} legacyUnknown=${delivery.unknownLegacyOfferEvents}`);
  for (const row of delivery.byChannel) {
    log(`  ${row.channel.padEnd(23)} selected=${row.selected} delivered=${row.delivered} dropped=${row.dropped} survive=${formatAdoptionRate(row.survivalRate)}`);
  }
  const lifecycle = data.lifecycleCoverage;
  // "session-exact" is load-bearing: outcome coverage below counts sessionless loads too, so the
  // two `loaded=` numbers legitimately differ and the operator must be able to tell them apart.
  log(`lifecycle [${lifecycle.status}] (session-exact): loaded=${lifecycle.loadedCheckpoints} applied=${lifecycle.appliedCheckpoints} (after-load=${lifecycle.appliedAfterLoadCheckpoints}, receipt-linked=${lifecycle.receiptLinkedAppliedCheckpoints}) rated=${lifecycle.ratedCheckpoints} (after-application=${lifecycle.ratedAfterApplicationCheckpoints}) load→apply=${formatAdoptionRate(lifecycle.loadedToAppliedRate)} apply→rate=${formatAdoptionRate(lifecycle.appliedToRatedRate)} verified=${lifecycle.verifiedRatedCheckpoints}`);
  if (lifecycle.applicationWithoutLoad || lifecycle.ratingWithoutApplication) {
    log(`  broken joins: application-without-load=${lifecycle.applicationWithoutLoad} rating-without-application=${lifecycle.ratingWithoutApplication}`);
  }
  if (lifecycle.sessionless.loadEvents || lifecycle.sessionless.applicationEvents || lifecycle.sessionless.ratingEvents) {
    log(`  sessionless evidence (excluded): loads=${lifecycle.sessionless.loadEvents} (source=${lifecycle.sessionless.loadSource}) applications=${lifecycle.sessionless.applicationEvents} ratings=${lifecycle.sessionless.ratingEvents}`);
  }
  const coverage = data.outcomeCoverage;
  log(`outcome coverage [${coverage.status}]: loaded=${coverage.total.loadedSkillCount} rated=${coverage.total.ratedSkillCount} (${formatAdoptionRate(coverage.total.coverageRate)}) mix helped=${coverage.outcomeMix.helped} neutral=${coverage.outcomeMix.neutral} misled=${coverage.outcomeMix.misled} stale=${coverage.outcomeMix.stale}`);
  for (const row of coverage.bySurface.slice(0, 6)) {
    log(`  ${row.surface.padEnd(12)} loaded=${row.loadedSkillCount} rated=${row.ratedSkillCount} (${formatAdoptionRate(row.coverageRate)})`);
  }
  if (coverage.unattributedOutcomeEvents > 0) log(`  unattributed outcome events: ${coverage.unattributedOutcomeEvents}`);
  if (coverage.unresolvedLoadedSlugs > 0) log(`  unresolved loaded slugs: ${coverage.unresolvedLoadedSlugs}`);
  if (coverage.discardedRawOutcomeEvents > 0 || coverage.discardedLedgerOutcomeEvents > 0) {
    log(`  deduped rating rows: raw=${coverage.discardedRawOutcomeEvents} ledger=${coverage.discardedLedgerOutcomeEvents}`);
  }
  const compliance = data.closeoutCompliance;
  log(`closeout compliance [${compliance.status}]: ${formatAdoptionRate(compliance.complianceRate)} (${compliance.compliantSessions}/${compliance.eligibleSessions} sessions; outcome=${compliance.compliantViaOutcome} no_skill=${compliance.compliantViaNoSkill}${compliance.sessionlessEligible ? ` sessionless-stops-excluded=${compliance.sessionlessEligible}` : ""}${compliance.sessionlessNoSkillCloseouts ? ` sessionless-no-skill-excluded=${compliance.sessionlessNoSkillCloseouts}` : ""})`);
  const forge = data.forgeActivity;
  log(`forge [${forge.status}]: updates=${forge.updateActions} creates=${forge.createActions} ratio=${formatAdoptionRate(forge.updateVsCreateRatio)} no-skill=${forge.recordNoSkillCount} basis=${forge.basis}`);
  const reuseAfterChange = data.reuseAfterChange;
  log(`reuse after change [${reuseAfterChange.status}]: reused=${reuseAfterChange.reusedSkills} changed=${reuseAfterChange.changedSkills} rate=${formatAdoptionRate(reuseAfterChange.reuseRate)}`);
  if (data.leaderboards.mostIgnored.length) {
    log("most ignored:");
    for (const entry of data.leaderboards.mostIgnored) {
      log(`  ${entry.name}: offered=${entry.offered} loaded=${entry.loaded} ignored=${entry.ignored} undecided=${entry.undecided} ignoreRate=${formatAdoptionRate(entry.ignoreRate)} (all-time offers=${entry.cumulative.offers} ignored=${entry.cumulative.ignored})`);
    }
  }
  if (data.leaderboards.bestHelped.length) {
    log("best helped:");
    for (const entry of data.leaderboards.bestHelped) {
      log(`  ${entry.name}: effectiveness=${formatAdoptionRate(entry.effectivenessScore)} helped=${entry.outcomes.helped} misled=${entry.outcomes.misled}`);
    }
  }
  if (data.missingSignals?.length) {
    log("missing signals:");
    for (const signal of data.missingSignals) log(`  ${signal.section}.${signal.signal}: ${signal.reason}`);
  }
  return true;
}

function renderHubHealth(payload: object, log: HumanLog): boolean {
  const data = payload as HubHealthHumanPayload;
  log(`hub health computedAt=${data.computedAt ?? "unknown"} scope=${data.scope?.workspaceId ?? "unknown"}${data.scope?.projectId ? `/${data.scope.projectId}` : ""}`);
  if (data.lastSnapshot) log(`last snapshot: ${data.lastSnapshot.age ?? "unknown"} (${data.lastSnapshot.computedAt ?? "unknown"})`);
  log("axis         score  evidence");
  const axisNames: HubHealthAxisName[] = ["retrieval", "skills", "governance", "reliability"];
  for (const name of axisNames) {
    const axis = data.axes?.[name];
    const warnings = axis?.missingSignals?.length ? ` warnings=${axis.missingSignals.length}` : "";
    log(`${name.padEnd(12)} ${formatHealthScore(axis?.score).padEnd(6)} ${axis?.strongestEvidence ?? "insufficient-data"}${warnings}`);
  }
  if (data.missingSignals?.length) {
    log("missing signals:");
    for (const signal of data.missingSignals.slice(0, 8)) {
      log(`  ${signal.axis}.${signal.signal}: ${signal.reason}`);
    }
    if (data.missingSignals.length > 8) log(`  ... ${data.missingSignals.length - 8} more`);
  }
  if (data.repoBenchReward) {
    const bench = data.repoBenchReward;
    const score = typeof bench.score === "number" ? bench.score.toFixed(5) : "unknown";
    log(`repo bench reward (separate stream): score=${score} floorsOk=${bench.floorsOk ?? "unknown"} commitReady=${bench.commitReady ?? "unknown"} axes=${bench.presentAxisCount ?? "unknown"} worst=${bench.worstAxisKey ?? "none"}`);
    if (bench.path) log(`bench report: ${bench.path}`);
  }
  return true;
}

function renderLatencyReport(payload: object, log: HumanLog): boolean {
  const data = payload as {
    spanCount?: number;
    report?: ReturnType<typeof buildLatencyReport>;
  };
  const report = data.report;
  log(`latency spans=${data.spanCount ?? 0} total=${report?.totalMs ?? 0}ms telemetryOverhead=${report?.telemetryOverheadMs ?? 0}ms`);
  if (report?.spans?.length) {
    log("top spans:");
    for (const span of report.spans.slice(0, 10)) {
      log(`  ${span.unitKind}:${span.unitName} duration=${span.durationMs}ms self=${span.selfMs}ms pct=${span.percentOfTrace}% status=${span.status}`);
    }
  }
  if (report?.aggregates?.length) {
    log("aggregates:");
    for (const aggregate of report.aggregates.slice(0, 10)) {
      log(`  ${aggregate.unitKind}:${aggregate.unitName} n=${aggregate.count} p50=${aggregate.p50Ms}ms p95=${aggregate.p95Ms}ms p99=${aggregate.p99Ms}ms`);
    }
  }
  return true;
}

function renderBenchLatencyRun(payload: object, log: HumanLog): boolean {
  const data = payload as {
    runId?: string;
    suite?: string;
    scenarioCount?: number;
    spanCount?: number;
    failedScenarioCount?: number;
    reportCommand?: string;
    reportPath?: string;
    report?: ReturnType<typeof buildLatencyReport>;
  };
  log(`bench-latency-run ${data.suite ?? "standard"} run=${data.runId ?? "unknown"} scenarios=${data.scenarioCount ?? 0} spans=${data.spanCount ?? 0} failed=${data.failedScenarioCount ?? 0}`);
  log(`total=${data.report?.totalMs ?? 0}ms telemetryOverhead=${data.report?.telemetryOverheadMs ?? 0}ms`);
  if (data.report?.spans?.length) {
    log("top spans:");
    for (const span of data.report.spans.slice(0, 10)) {
      log(`  ${span.unitKind}:${span.unitName} duration=${span.durationMs}ms self=${span.selfMs}ms pct=${span.percentOfTrace}% status=${span.status}`);
    }
  }
  log(`report: ${data.reportCommand ?? "hub bench-latency-report --session <runId> --json"}`);
  if (data.reportPath) log(`wrote: ${data.reportPath}`);
  return true;
}

function renderBenchFrontendRun(payload: object, log: HumanLog): boolean {
  const data = payload as {
    mode?: string;
    runId?: string;
    scenarioCount?: number;
    spanCount?: number;
    failedScenarioCount?: number;
    reportPath?: string;
    report?: ReturnType<typeof buildFrontendLatencyReport>;
    frontend?: FrontendBenchmarkRunResult["frontend"];
    routeCount?: number;
    routes?: Array<{ path: string; origin: string }>;
  };
  if (data.mode === "dry-run") {
    log(`bench-frontend-run dry-run routes=${data.routeCount ?? data.routes?.length ?? 0}`);
    for (const route of data.routes?.slice(0, 20) ?? []) log(`  ${route.origin}:${route.path}`);
    return true;
  }
  log(`bench-frontend-run run=${data.runId ?? "unknown"} scenarios=${data.scenarioCount ?? 0} spans=${data.spanCount ?? 0} failed=${data.failedScenarioCount ?? 0}`);
  log(`total=${data.report?.totalMs ?? 0}ms routes=${data.frontend?.routeCount ?? 0} steps=${data.frontend?.stepCount ?? 0}`);
  if (data.frontend?.dominantCosts?.length) {
    log("dominant costs:");
    for (const cost of data.frontend.dominantCosts.slice(0, 10)) {
      log(`  ${cost.route} ${cost.stepId} duration=${cost.durationMs}ms dominant=${cost.dominantSegment}:${cost.dominantMs}ms`);
    }
  }
  if (data.reportPath) log(`wrote: ${data.reportPath}`);
  return true;
}

function renderBenchFrontendReport(payload: object, log: HumanLog): boolean {
  const data = payload as {
    spanCount?: number;
    report?: ReturnType<typeof buildFrontendLatencyReport>;
  };
  log(`bench-frontend-report spans=${data.spanCount ?? 0} total=${data.report?.totalMs ?? 0}ms`);
  for (const span of data.report?.spans?.slice(0, 10) ?? []) {
    log(`  ${span.unitKind}:${span.unitName} duration=${span.durationMs}ms self=${span.selfMs}ms pct=${span.percentOfTrace}% status=${span.status}`);
  }
  return true;
}

function renderBenchLatencyOverhead(payload: object, log: HumanLog): boolean {
  const data = payload as {
    iterations?: number;
    baselineNsPerOp?: number;
    disabledNsPerOp?: number;
    deltaNsPerOp?: number;
    deltaPercent?: number;
  };
  log(`latency disabled overhead iterations=${data.iterations ?? 0}`);
  log(`baseline=${(data.baselineNsPerOp ?? 0).toFixed(3)}ns/op disabled=${(data.disabledNsPerOp ?? 0).toFixed(3)}ns/op delta=${(data.deltaNsPerOp ?? 0).toFixed(3)}ns/op (${(data.deltaPercent ?? 0).toFixed(3)}%)`);
  return true;
}

function renderTaskBrief(payload: object, log: HumanLog): boolean {
  if (!("brief" in payload)) return false;
  // The brief is markdown destined for the delegate's prompt — print it raw.
  log(String((payload as { brief: string }).brief));
  return true;
}

function renderTaskMessages(payload: object, log: HumanLog): boolean {
  if (!("messages" in payload)) return false;
  const messages = (payload as { messages: DelegationMessage[] }).messages;
  if (messages.length === 0) {
    log("No delegation messages match.");
    return true;
  }
  for (const message of messages) {
    const headline = message.body.length > 100 ? `${message.body.slice(0, 100)}…` : message.body;
    log(`[${message.status}] ${message.kind} ${message.id} — ${headline}`);
    if (message.options.length > 0) log(`  options: ${message.options.join(" | ")}${message.proposedDefault ? ` (default: ${message.proposedDefault})` : ""}`);
    if (message.expiresAt && message.status === "pending") log(`  expires: ${message.expiresAt}`);
    if (message.answer) log(`  answer: ${message.answer}${message.resolution === "expired-with-default" ? " (expired to default)" : ""}`);
  }
  return true;
}

function renderConnect(payload: object, log: HumanLog): boolean {
  const data = payload as {
    mode?: string;
    workspaceId?: string;
    projectId?: string;
    scope?: { workspaceId?: string; projectId?: string };
    surfaces?: string[];
    detectedSurfaces?: string[];
    surfacePlans?: { surface: string; willWrite: number; willSkip: number; conflicts: number }[];
    contextSources?: { name: string; status: string; kind: string; rootUri: string }[];
    warnings?: string[];
    bugWatch?: string[];
    cliCommand?: CliCommandHumanPayload;
    restart?: { required: boolean; hints: { surface: string; hint: string }[] };
    enrollment?: {
      status: string;
      agentId: string;
      surface: string;
      tokenPreview: string;
      claimCode?: string;
      claimCodePreview?: string;
      claimExpiresAt?: string;
      claimUrl?: string;
      backend?: string;
      storePath?: string;
      hubUrl: string;
      agentConfigPath: string;
      machineLabel: string;
      claimed?: boolean;
      agentConfigPersisted?: boolean;
    };
    applied?: {
      repoBinding?: { path?: string };
      surfaces?: { surface: string; written: string[]; skipped: string[]; errors: { path: string; message: string }[] }[];
      configFiles?: { surface: string; path: string; action: string; reason: string }[];
      memoryBlocks?: { surface: string; label: string; path: string; action: string }[];
      cliShims?: { name: string; path: string; action: string; reason: string }[];
      contextSources?: { candidate: { name: string; rootUri: string; status: string }; skipped?: boolean; reason?: string; receipt?: { id: string } }[];
      verification?: { surface: string; actorId: string; actorFound: boolean; hookDecision: string; contextSources: number; operator?: string }[];
    };
  };
  const skillMirror = (payload as { skillMirror?: { consent?: string; applied?: boolean; error?: string } }).skillMirror;
  log(`Serai connect — ${data.mode === "plan" ? "plan / dry-run" : "applied"}`);
  log(`surfaces: ${(data.surfaces ?? []).join(", ") || "none"}`);
  log(`workspace: ${data.workspaceId ?? data.scope?.workspaceId ?? "unknown"}`);
  log(`project: ${data.projectId ?? data.scope?.projectId ?? "global (machine wiring only)"}`);
  if (data.applied?.repoBinding?.path) log(`binding: ${data.applied.repoBinding.path}`);
  if (data.detectedSurfaces?.length) log(`detected: ${data.detectedSurfaces.join(", ")}`);
  for (const warning of data.warnings ?? []) log(`warning: ${warning}`);
  // D6 mirror-on-connect consent: name exactly what the local-skill mirror will/did stage.
  if (skillMirror?.consent) {
    log(`skill mirror: ${skillMirror.consent}${skillMirror.error ? ` (mirror error: ${skillMirror.error})` : ""}`);
  }
  if (data.enrollment) {
    const enrollment = data.enrollment;
    if (enrollment.status === "reused" || enrollment.claimed) {
      log(`\nAgent identity: ${enrollment.agentId} (${enrollment.surface}, token ${enrollment.tokenPreview}) — already claimed.`);
      log(enrollment.agentConfigPersisted
        ? `  config: ${enrollment.agentConfigPath}`
        : "  config: env-only token (not written to disk)");
    } else {
      log(`\nAgent identity ${enrollment.status === "reissued" ? "reissued" : "enrolled"}: ${enrollment.agentId} (${enrollment.surface})`);
      log(enrollment.agentConfigPersisted
        ? `  token preview: ${enrollment.tokenPreview} (stored: ${enrollment.agentConfigPath}, mode 0600)`
        : `  token preview: ${enrollment.tokenPreview} (provided by SERAI_AGENT_TOKEN; not written to disk)`);
      if (enrollment.claimCode) {
        log(`  claim code (shown once): ${enrollment.claimCode}`);
      }
      if (enrollment.backend === "supabase" && enrollment.claimUrl) {
        log(`  claim URL: ${enrollment.claimUrl}`);
      }
      if (enrollment.claimExpiresAt) {
        log(`  expires: ${enrollment.claimExpiresAt}`);
      }
      if (enrollment.backend === "supabase") {
        log(`  Sign in at ${new URL(enrollment.hubUrl).origin} and paste the code to re-home this agent into your workspace.`);
      } else {
        log(`  Local enrollment (${enrollment.backend ?? "local"}): ${enrollment.storePath ?? "process memory (not durable)"}.`);
        log("  The local owner manages this store. Use approval decide for local approvals; an explicit --ownerOverride is required to approve your own request.");
        log("  This claim code belongs to the local store; it cannot be claimed on the hosted app.");
      }
    }
  }
  if (data.surfacePlans?.length) {
    log("\nAgent installs:");
    for (const plan of data.surfacePlans) {
      log(`  ${plan.surface}: ${plan.willWrite} writes, ${plan.willSkip} unchanged, ${plan.conflicts} conflicts`);
    }
  }
  if (data.contextSources?.length) {
    log("\nManaged context:");
    for (const source of data.contextSources) {
      log(`  [${source.status}] ${source.name} (${source.kind})`);
    }
  }
  if (data.applied) {
    log("\nApplied surfaces:");
    for (const surface of data.applied.surfaces ?? []) {
      log(`  ${surface.surface}: ${surface.written.length} written, ${surface.skipped.length} skipped, ${surface.errors.length} errors`);
      for (const err of surface.errors) log(`    ERROR ${err.path}: ${err.message}`);
    }
    log("\nManaged config:");
    for (const file of data.applied.configFiles ?? []) {
      log(`  [${file.action}] ${file.surface}: ${file.path}`);
    }
    if (data.applied.memoryBlocks && data.applied.memoryBlocks.length > 0) {
      log("\nMemory-file blocks:");
      for (const block of data.applied.memoryBlocks) {
        log(`  [${block.action}] ${block.label}: ${block.path}`);
      }
    }
    if (data.applied.cliShims && data.applied.cliShims.length > 0) {
      log("\nLocal CLI shims:");
      for (const shim of data.applied.cliShims) {
        log(`  [${shim.action}] ${shim.name}: ${shim.path} (${shim.reason})`);
      }
    }
    log("\nRegistered context:");
    for (const source of data.applied.contextSources ?? []) {
      const status = source.skipped ? `skipped: ${source.reason}` : `receipt: ${source.receipt?.id ?? "missing"}`;
      log(`  ${source.candidate.name}: ${status}`);
    }
    log("\nVerification:");
    for (const item of data.applied.verification ?? []) {
      log(`  ${item.surface}: actor=${item.actorId}${item.actorFound ? "" : " (fallback)"} hook=${item.hookDecision} contextSources=${item.contextSources}${item.operator ? ` runAs=${item.operator}` : ""}`);
    }
  } else {
    log("\nThis was a dry run. Re-run without --dryRun to connect now.");
  }
  renderCliCommandStatus(data.cliCommand, log);
  if (data.restart?.required) {
    log("\nRestart required (hooks/MCP/skills load on client start):");
    for (const hint of data.restart.hints) log(`  ${hint.surface}: ${hint.hint}`);
    // Dogfood F6: a fresh/rotated identity makes this explicit — already-running
    // sessions (including a live serai MCP server process) keep the PREVIOUS
    // token in memory and silently fail to reach the hub until restarted.
    if (data.enrollment && data.enrollment.status !== "reused") {
      log("  NOTE: sessions already running keep the OLD token until restarted — they cannot act as this new identity.");
    }
  }
  if (data.bugWatch?.length) {
    log("\nUpstream bug watch:");
    for (const bug of data.bugWatch) log(`  - ${bug}`);
  }
  return true;
}

function renderDoctor(payload: object, log: HumanLog): boolean {
  const data = payload as {
    homeDir?: string;
    allWired?: boolean;
    restartRequired?: boolean;
    harness?: { pendingRestart?: boolean; crossSurfaceForkNotes?: string[] };
    sessionStartHousekeeping?: {
      surfaces?: Record<string, { recordedAt: string; report: string }>;
      hermesPendingOutbox?: string;
    };
    doctorNotices?: Array<{ code?: string; detail?: string; remediation?: string }>;
    hookLatency?: HookLatencyReport;
    cliCommand?: CliCommandHumanPayload;
    cliBundle?: {
      present?: boolean;
      embeddedCommit?: string | null;
      currentHead?: string | null;
      sourceDirty?: boolean | null;
      sourceInputsCurrent?: boolean;
      attestationStatus?: string;
      attestedInputCount?: number | null;
      current?: boolean;
      warning?: string;
    };
    sqliteLedger?: { path?: string; findings?: Array<{ detail?: string; fix?: string }> };
    advisories?: Array<{ detail?: string }>;
    reap?: { signalled?: number; skipped?: number; results?: Array<{ homeDir?: string; pid?: number; outcome?: string; reason?: string }> };
    surfaces?: {
      surface: string;
      wired: boolean;
      missing: string[];
      checks: { name: string; ok: boolean; detail: string }[];
      fix?: string;
      restartHint?: string;
    }[];
    probe?: {
      armed: boolean;
      nonce: string;
      trust: "confirmed" | "failed";
      instruction: string;
      remediation?: string;
      foundReceiptId?: string;
    };
    bypass?: { active?: boolean; source?: string; markerPath?: string };
  };
  renderCodebaseBypassBanner(data.bypass, log);
  log(`Serai doctor — ${data.allWired ? "all surfaces wired" : "wiring incomplete"}`);
  for (const surface of data.surfaces ?? []) {
    log(`\n${surface.surface}: ${surface.wired ? "wired" : `missing ${surface.missing.join(", ")}`}`);
    for (const check of surface.checks) {
      log(`  [${check.ok ? "x" : " "}] ${check.name} — ${check.detail}`);
    }
    if (!surface.wired) {
      if (surface.fix) log(`  fix: ${surface.fix}`);
      if (surface.restartHint) log(`  then: ${surface.restartHint}`);
    }
  }
  if ((data.surfaces ?? []).length === 0) {
    log("\nNo local agent surfaces detected. Run `hub connect --surfaces <surface>` to wire one.");
  }
  // A same-slug byte fork across surfaces is informational — it never fails a surface's currency,
  // so without its own line it would be visible only under `--json`. Each line names every copy
  // with that copy's own status and the exact command that reconciles it.
  if (data.harness?.crossSurfaceForkNotes?.length) {
    log("\nCross-surface skill copies that disagree (informational):");
    for (const note of data.harness.crossSurfaceForkNotes) log(`  - ${note}`);
  }
  // HUBREV-P4: SessionStart no longer injects its housekeeping; this is where it lives now.
  const housekeepingSurfaces = Object.entries(data.sessionStartHousekeeping?.surfaces ?? {});
  if (housekeepingSurfaces.length || data.sessionStartHousekeeping?.hermesPendingOutbox) {
    log("\nSession-start housekeeping (kept out of the session context):");
    for (const [surface, entry] of housekeepingSurfaces) log(`  - ${surface} (last SessionStart ${entry.recordedAt}): ${entry.report}`);
    if (data.sessionStartHousekeeping?.hermesPendingOutbox) log(`  - ${data.sessionStartHousekeeping.hermesPendingOutbox}`);
  }
  if (data.doctorNotices?.length) {
    log("\nOperator notices:");
    for (const notice of data.doctorNotices) {
      log(`  warning: ${notice.detail ?? "A local diagnostic needs attention."}`);
      if (notice.remediation) log(`  next: ${notice.remediation}`);
    }
  }
  if (data.hookLatency) {
    log("");
    for (const line of renderHookLatencyLines(data.hookLatency)) log(line);
  }
  renderCliCommandStatus(data.cliCommand, log);
  if (data.harness?.pendingRestart) {
    log("\n⟳ A Serai harness update is pending — fully restart this client to load the refreshed skills/hooks/MCP.");
  }
  if (data.cliBundle) {
    log(`\nCLI bundle: ${data.cliBundle.present ? "present" : "missing"}`);
    log(`  embedded commit: ${data.cliBundle.embeddedCommit ?? "unknown"}`);
    log(`  current head: ${data.cliBundle.currentHead ?? "unknown"}`);
    log(`  git source dirty: ${data.cliBundle.sourceDirty === null || data.cliBundle.sourceDirty === undefined ? "unknown" : String(data.cliBundle.sourceDirty)}`);
    log(`  attested inputs current: ${String(data.cliBundle.sourceInputsCurrent ?? false)}`);
    log(`  attestation: ${data.cliBundle.attestationStatus ?? "missing"} (${data.cliBundle.attestedInputCount ?? 0} inputs)`);
    log(`  current: ${String(data.cliBundle.current ?? false)}`);
    if (data.cliBundle.warning) log(`  warning: ${data.cliBundle.warning}`);
  }
  if (data.sqliteLedger?.findings?.length) {
    log(`\nLocal SQLite ledger: ${data.sqliteLedger.path ?? "unknown"}`);
    for (const finding of data.sqliteLedger.findings) {
      log(`  warning: ${finding.detail ?? "ledger permissions are wider than owner-only"}`);
      if (finding.fix) log(`  fix: ${finding.fix}`);
    }
  }
  if (data.advisories?.length) {
    log("\nAdvisories (informational):");
    for (const finding of data.advisories) log(`  - ${finding.detail ?? "local diagnostic finding"}`);
  }
  if (data.reap) {
    log(`\nReap (SIGTERM only): ${data.reap.signalled ?? 0} signalled, ${data.reap.skipped ?? 0} skipped`);
    for (const result of data.reap.results ?? []) {
      log(`  - ${result.outcome === "signalled" ? "signalled" : `skipped (${result.reason ?? "unknown"})`}: pid ${result.pid ?? "none"} ${result.homeDir ?? ""}`.trimEnd());
    }
  }
  if (data.probe) {
    log(`\nProbe trust: ${data.probe.trust === "confirmed" ? "CONFIRMED — a live hook fired" : "FAILED — no hook fired with the armed nonce"}`);
    log(`  nonce: ${data.probe.nonce}`);
    for (const line of data.probe.instruction.split("\n")) log(`  ${line}`);
    if (data.probe.remediation) log(`  remediation: ${data.probe.remediation}`);
  }
  return true;
}

function renderOnboard(payload: object, log: HumanLog): boolean {
  const data = payload as {
    mode?: string;
    surface?: string;
    willWrite?: number;
    willSkip?: number;
    conflicts?: number;
    files?: { action: string; path: string; reason: string }[];
    snippets?: { label: string; language: string; content: string }[];
    nextSteps?: string[];
    bugWatch?: string[];
    applied?: { written?: string[]; skipped?: string[]; errors?: { path: string; message: string }[] };
  };
  log(`Serai onboard — surface: ${data.surface ?? "?"} (${data.mode === "apply" ? "applied" : "plan / dry-run"})`);
  log(`  will write: ${data.willWrite ?? 0}    unchanged: ${data.willSkip ?? 0}    conflicts: ${data.conflicts ?? 0}`);
  if (data.conflicts && data.conflicts > 0) {
    log("  conflicts present — rerun with --force to overwrite differing files.");
  }
  if (data.files && data.files.length > 0) {
    log("\nFiles:");
    for (const file of data.files) {
      log(`  [${file.action}] ${file.path}    (${file.reason})`);
    }
  }
  if (data.snippets && data.snippets.length > 0) {
    for (const snippet of data.snippets) {
      log(`\n--- ${snippet.label} (${snippet.language}) ---`);
      log(snippet.content);
    }
  }
  if (data.nextSteps && data.nextSteps.length > 0) {
    log("\nNext steps:");
    for (const step of data.nextSteps) log(`  - ${step}`);
  }
  if (data.bugWatch && data.bugWatch.length > 0) {
    log("\nUpstream bug watch:");
    for (const bug of data.bugWatch) log(`  - ${bug}`);
  }
  if (data.applied) {
    log(`\nApplied: ${data.applied.written?.length ?? 0} written, ${data.applied.skipped?.length ?? 0} skipped, ${data.applied.errors?.length ?? 0} errors.`);
    for (const err of data.applied.errors ?? []) {
      log(`  ERROR ${err.path}: ${err.message}`);
    }
  }
  if (data.mode !== "apply") {
    log("\nThis was a dry run. Re-run with --apply to write the files above.");
  }
  return true;
}

// The reason codes `vault status --health` may print; anything else renders as "other".
const VAULT_HEALTH_SKIP_REASONS = new Set(["attachment", "canvas", "excalidraw", "embedded-attachment", "symlink", "too-large", "excluded-by-glob", "secret", "other"]);

function renderVault(payload: object, log: HumanLog): boolean {
  const data = payload as {
    source?: { id: string; name: string; rootUri?: string };
    skipped?: boolean;
    applied?: boolean;
    plan?: { summary?: Record<string, number>; aborted?: boolean };
    mutations?: Record<string, number>;
    manifestCount?: number;
    skippedCount?: number;
    lastSyncedAt?: string;
    syncMode?: string;
    health?: {
      evaluatedAt: string;
      summary: { total: number; unresolvedLinks: number; stale: number; needsReindex: number };
      skippedByReason: Record<string, number>;
    };
  };
  log(`Serai vault: ${data.source?.name ?? data.source?.id ?? "unknown"}`);
  if (typeof data.skipped === "boolean") log(`  connect: ${data.skipped ? "already registered" : "registered"}`);
  if (data.syncMode) log(`  sync mode: ${data.syncMode}`);
  if (data.plan?.summary) {
    log(`  plan: ${JSON.stringify(data.plan.summary)}${data.plan.aborted ? " (aborted)" : ""}`);
    log(`  mode: ${data.applied ? "applied" : "dry-run"}`);
  }
  if (data.mutations) log(`  mutations: ${JSON.stringify(data.mutations)}`);
  if (typeof data.manifestCount === "number") log(`  manifest entries: ${data.manifestCount}`);
  if (typeof data.skippedCount === "number") log(`  skipped entries: ${data.skippedCount}`);
  if (data.lastSyncedAt) log(`  last synced: ${data.lastSyncedAt}`);
  if (data.health) {
    // Counts and fixed reason codes only: the health block never carries a path, title or body.
    log("  health: last synced snapshot (local files not re-read)");
    if (!data.lastSyncedAt) log("  warning: no completed sync yet");
    log(`  evaluated at: ${data.health.evaluatedAt}`);
    log(`  readable active documents: ${data.health.summary.total}`);
    log(`  unresolved links: ${data.health.summary.unresolvedLinks}`);
    log(`  stale documents: ${data.health.summary.stale}`);
    log(`  documents needing reindex: ${data.health.summary.needsReindex}`);
    for (const [reason, count] of Object.entries(data.health.skippedByReason)) {
      log(`  skipped (${VAULT_HEALTH_SKIP_REASONS.has(reason) ? reason : "other"}): ${count}`);
    }
    if (data.health.summary.unresolvedLinks > 0) log("  next: fix the unresolved links in the vault, then sync again");
    if (data.health.summary.needsReindex > 0) log("  next: reindex the affected documents");
    if (data.health.summary.stale > 0) log("  next: review the stale notes at their source");
  }
  return true;
}

function renderCrew(payload: object, log: HumanLog): boolean {
  const data = payload as {
    operator?: { profile?: { preferredName: string; roleSummary?: string; handle?: string }; injection: { enabled: boolean; mode: string } };
    markdown?: string;
    profiles?: { id: string; preferredName: string; status: string; scope: string; handle?: string }[];
    registrations?: { id: string; actorId: string; seatProfileId: string; status: string; sessionId?: string }[];
    stack?: { layers: { kind: string; label: string; detail?: string; enabled: boolean }[]; summary: string };
  };
  log("Serai crew");
  if (data.operator?.profile) {
    const p = data.operator.profile;
    log(`  active operator: ${p.preferredName}${p.handle ? ` (@${p.handle})` : ""}${p.roleSummary ? ` — ${p.roleSummary}` : ""}`);
    log(`  injection: ${data.operator.injection.enabled ? "enabled" : "disabled"} (${data.operator.injection.mode})`);
  } else {
    log("  no active operator bound for this surface/session.");
  }
  if (data.profiles && data.profiles.length > 0) {
    log(`\nProfiles in scope (${data.profiles.length}):`);
    for (const profile of data.profiles) {
      log(`  - ${profile.preferredName} [${profile.status}, ${profile.scope}]${profile.handle ? ` @${profile.handle}` : ""}`);
    }
  }
  if (data.registrations && data.registrations.length > 0) {
    log(`\nRegistrations (${data.registrations.length}):`);
    for (const reg of data.registrations) {
      log(`  - ${reg.id}: actor=${reg.actorId} seat=${reg.seatProfileId} ${reg.status}${reg.sessionId ? ` session=${reg.sessionId}` : ""}`);
    }
  }
  if (data.stack) {
    log(`\nContext stack: ${data.stack.summary}`);
    for (const layer of data.stack.layers) {
      log(`  [${layer.enabled ? "x" : " "}] ${layer.kind.padEnd(14)} ${layer.label}${layer.detail ? ` — ${layer.detail}` : ""}`);
    }
  }
  return true;
}

function renderStatus(payload: object, log: HumanLog): boolean {
  const status = payload as {
    pendingApprovals?: number;
    tools?: number;
    contextSources?: number;
    documents?: number;
    soulProfiles?: number;
    harnessProfiles?: number;
    activeKeys?: number;
    localVectorCache?: { status?: string; reason?: string; vectorCount?: number };
    health?: {
      hydration?: { status?: string; facets?: string[]; reason?: string };
      mem0?: { status?: string; reason?: string };
      adoption?: { measurementGap?: boolean; reasons?: string[] };
      retrievalMaintenance?: { maintenanceDue: boolean | null; reason?: string };
    };
    bypass?: { active?: boolean; source?: string; markerPath?: string };
  };
  renderCodebaseBypassBanner(status.bypass, log);
  log("Serai hub status");
  log(`pending approvals: ${status.pendingApprovals ?? 0}`);
  log(`scoped tools: ${status.tools ?? 0}`);
  log(`context sources: ${status.contextSources ?? 0}`);
  log(`documents: ${status.documents ?? 0}`);
  log(`soul profiles: ${status.soulProfiles ?? 0}`);
  log(`harness profiles: ${status.harnessProfiles ?? 0}`);
  log(`active keys: ${status.activeKeys ?? 0}`);
  if (status.localVectorCache) {
    const cache = status.localVectorCache;
    const detail = cache.reason ?? (cache.vectorCount !== undefined ? `${cache.vectorCount} vectors` : undefined);
    log(`local vector cache: ${cache.status ?? "unknown"}${detail ? ` (${detail})` : ""}`);
  }
  if (status.health) {
    const { hydration, mem0, adoption, retrievalMaintenance } = status.health;
    if (hydration) log(`hydration: ${hydration.status ?? "unknown"}${hydration.facets?.length ? ` (${hydration.facets.join(", ")})` : ""}`);
    if (mem0) log(`external memory: ${mem0.status ?? "unknown"}${mem0.reason ? ` (${mem0.reason})` : ""}`);
    if (adoption) log(`adoption measurement: ${adoption.measurementGap ? "gap" : "complete"}${adoption.reasons?.length ? ` (${adoption.reasons.join("; ")})` : ""}`);
    if (retrievalMaintenance) log(`retrieval maintenance due: ${retrievalMaintenance.maintenanceDue === null ? "unknown" : retrievalMaintenance.maintenanceDue}${retrievalMaintenance.reason ? ` (${retrievalMaintenance.reason})` : ""}`);
  }
  return true;
}

function renderAdoption(payload: object, log: HumanLog): boolean {
  const data = payload as HubAdoptionHumanPayload;
  if (Array.isArray(data.humanLines) && data.humanLines.length > 0) {
    for (const line of data.humanLines) log(line);
    return true;
  }
  const scopeLabel = `${data.scope?.workspaceId ?? "unknown"}${data.scope?.projectId ? `/${data.scope.projectId}` : ""}`;
  log(`adoption window=${data.windowDays}d scope=${scopeLabel} source=${data.windowCoverage?.source ?? "unknown"}`);
  log(`funnel: observed=${data.total?.observedToolCalls ?? 0} hub_routed=${data.total?.hubRoutedCalls ?? 0} bypass=${data.total?.bypassEvents ?? 0} tagged_bypass_proxy=${formatAdoptionRate(data.total?.bypassRate)}`);
  for (const row of data.byActorSurface?.slice(0, 8) ?? []) {
    log(`  ${String(row.actorId).padEnd(20)} ${row.surface.padEnd(12)} observed=${row.observedToolCalls} hub=${row.hubRoutedCalls} bypass=${row.bypassEvents} tagged_bypass_proxy=${formatAdoptionRate(row.bypassRate)}`);
  }
  return true;
}

// Both spellings: `hub skill doctor` mints the variant `skill:doctor` and delegates to the
// dashed verb, so the human reader must recognise the label commandVariantFor actually produced.
function renderSkillDoctor(payload: object, log: HumanLog): boolean {
  const data = payload as {
    findings?: Array<{ skillId?: string; kind?: string; detail?: string; evidence?: string }>;
    advisories?: Array<{ kind?: string; detail?: string }>;
    closeout?: SkillDoctorCloseoutSection;
    ratingDrought?: { status?: string; message?: string };
    receipt?: { id?: string };
  };
  const findings = data.findings ?? [];
  log(`skill doctor: ${findings.length} staleness finding${findings.length === 1 ? "" : "s"}`);
  for (const finding of findings) {
    const evidence = finding.evidence ? ` — ${finding.evidence}` : "";
    log(`  ${finding.skillId ?? "unknown"} [${finding.kind ?? "unknown"}] ${finding.detail ?? ""}${evidence}`);
  }
  for (const advisory of data.advisories ?? []) {
    log(`! advisory [${advisory.kind ?? "unknown"}]: ${advisory.detail ?? ""}`);
  }
  // The read-time closeout facts print AFTER the findings: staleness is this verb's headline,
  // and the closeout answers the different question of what THIS session did with its skills.
  for (const line of data.closeout?.lines ?? []) log(line);
  // Only a drought (or a snapshot too degraded to tell) earns a line; a healthy or quiet hub
  // prints nothing here.
  if (data.ratingDrought?.message) log(`! ${data.ratingDrought.message}`);
  if (data.receipt?.id) log(`receipt: ${data.receipt.id}`);
  return true;
}

function renderApprovals(payload: object, log: HumanLog): boolean {
  const data = payload as { approvals?: ApprovalRequest[]; approval?: ApprovalRequest };
  const approvals = data.approvals ?? (data.approval ? [data.approval] : []);
  const inputBound = approvals.some((approval) => isInputBoundApprovalTool(approval.toolName));
  if (inputBound || approvals.some((approval) => approvalDeadlineDisplay(approval))) {
    for (const approval of approvals) {
      const summary = [approval.id, approval.toolName, approval.status].map((value) => JSON.stringify(escapeApprovalDisplayValue(value))).join(" ");
      const deadline = approvalDeadlineDisplay(approval);
      const deadlineCopy = deadline ? ` ${deadline.label}: ${escapeApprovalDisplayValue(deadline.value)}` : "";
      if (!isInputBoundApprovalTool(approval.toolName)) {
        // Without an input-bound row the lines are only a labelled header: a row with no deadline
        // has nothing to label there.
        if (inputBound || deadline) log(`${summary}${deadlineCopy}`);
        continue;
      }
      const display = verifiedBoundInput(approval, sha256);
      if (!display) {
        log(`${summary}${deadlineCopy} bound input could not be verified`);
        continue;
      }
      const fields = Object.entries(display ?? {}).map(([key, value]) => `${key}=${JSON.stringify(escapeApprovalDisplayValue(value))}`);
      log(`${summary}${deadlineCopy} This approval authorizes exactly: ${fields.join(" ")}`);
    }
    // A list with no input-bound row used to print the whole payload (reason, risk, requester,
    // the request's receipt). The deadline lines label it; they do not replace it.
    return inputBound;
  }
  return false;
}

const HUMAN_RENDERERS: ReadonlyMap<string, HumanRenderer> = new Map<string, HumanRenderer>([
  ["whoami", renderWhoami],
  ["session-start", renderSessionStart],
  ["start", renderSessionStart],
  ["context-stats", renderContextStats],
  ["sync-status", renderSyncStatus],
  ["cache:doctor", renderCacheDoctor],
  ["bench-run", renderBenchRun],
  ["skills-adoption", renderSkillsAdoption],
  ["health", renderHubHealth],
  ["hub-health", renderHubHealth],
  ["latency-report", renderLatencyReport],
  ["bench-latency-report", renderLatencyReport],
  ["bench-latency-run", renderBenchLatencyRun],
  ["bench-frontend-run", renderBenchFrontendRun],
  ["bench-frontend-report", renderBenchFrontendReport],
  ["bench-latency-overhead", renderBenchLatencyOverhead],
  ["task:brief", renderTaskBrief],
  ["task:messages", renderTaskMessages],
  ["connect", renderConnect],
  ["doctor", renderDoctor],
  ["onboard", renderOnboard],
  ["vault-connect", renderVault],
  ["vault:connect", renderVault],
  ["vault-sync", renderVault],
  ["vault:sync", renderVault],
  ["vault-status", renderVault],
  ["vault:status", renderVault],
  ["crew", renderCrew],
  ["status", renderStatus],
  ["adoption", renderAdoption],
  ["skill-doctor", renderSkillDoctor],
  ["skill:doctor", renderSkillDoctor],
  ["approvals", renderApprovals],
  ["approval", renderApprovals]
]);

function renderDurableWritePrelude(payload: unknown, log: HumanLog): void {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const durable = payload as {
      durableWrite?: string;
      outboxSeq?: number;
      outboxReconciliation?: string;
      capacitySpill?: { outboxSeqs?: number[]; redriveWith?: string };
    };
    if (durable.durableWrite === "queued" && Number.isSafeInteger(durable.outboxSeq)) {
      log(`queued (outbox seq ${durable.outboxSeq})`);
    } else if (
      durable.durableWrite === "partial"
      && durable.outboxReconciliation === "non-prefix"
    ) {
      const liveSuffix = Number.isSafeInteger(durable.outboxSeq)
        ? ` through live seq ${durable.outboxSeq}`
        : " with no live outbox suffix";
      const spilled = durable.capacitySpill?.outboxSeqs?.filter(Number.isSafeInteger) ?? [];
      const spillSuffix = spilled.length > 0 ? `; capacity-spilled seqs ${spilled.join(", ")}` : "";
      log(`partial (outbox non-prefix${liveSuffix}${spillSuffix})`);
      if (durable.capacitySpill?.redriveWith) log(`redrive: ${durable.capacitySpill.redriveWith}`);
    }
  }
}

export function printHuman(
  command: string,
  payload: unknown,
  log: (line: string) => void,
  degradedFacets?: readonly string[]
): void {
  printHydrationDegradeWarning(degradedFacets);
  renderDurableWritePrelude(payload, log);
  if (typeof payload === "object" && payload) {
    // A Map, not an object literal: a command named after an Object.prototype member
    // (`toString`, `__proto__`) must never resolve to a renderer.
    if (HUMAN_RENDERERS.get(command)?.(payload, log)) return;
    const humanLines = (payload as { humanLines?: unknown }).humanLines;
    if (Array.isArray(humanLines) && humanLines.every((line) => typeof line === "string")) {
      for (const line of humanLines) log(line);
      return;
    }
  }

  log(serializeJsonPayload(payload, { recipeOutputRoute: recipeOutputRoute(command) }));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/** The connect state a connect/doctor/join payload reports, and its next step (command first). */
function connectContinuation(record: Record<string, unknown> | undefined): {
  connectState?: Record<string, unknown>;
  continuation?: string;
} {
  const connectState = isPlainRecord(record?.connectState)
    ? record.connectState
    : undefined;
  const nextAction = isPlainRecord(connectState?.nextAction)
    ? connectState.nextAction
    : undefined;
  const continuation = typeof nextAction?.command === "string"
    ? nextAction.command
    : typeof nextAction?.instruction === "string"
      ? nextAction.instruction
      : undefined;
  return { connectState, continuation };
}

function renderJoinContinuation(record: Record<string, unknown> | undefined, log: HumanLog): void {
  const { continuation } = connectContinuation(record);
  if (!continuation) throw new Error("hub join did not resolve a continuation instruction.");
  // Join deliberately prints one line and nothing else: no token, invitation
  // secret, hidden second step, or competing continuation.
  log(continuation);
}

function renderConnectStatePrelude(record: Record<string, unknown> | undefined, log: HumanLog): void {
  const { connectState, continuation } = connectContinuation(record);
  if (connectState && continuation) {
    log(`Connect state: ${String(connectState.state)}`);
    log(`Next: ${continuation}`);
  }
}

/**
 * Human connect output never carries the one-time claim material: the claim code is replaced by
 * its preview and the claim URL (which embeds the code) is dropped. `--json` keeps both for the
 * agent that must relay them. Works on a copy; the caller's payload is untouched.
 */
function maskConnectEnrollment(record: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainRecord(record.enrollment)) return record;
  const enrollment = record.enrollment;
  const printableEnrollment = {
    ...enrollment,
    claimCode: typeof enrollment.claimCodePreview === "string" ? enrollment.claimCodePreview : undefined,
    claimUrl: undefined
  };
  return { ...record, enrollment: printableEnrollment };
}

function renderDoctorRuntimeEpilogue(payloadRecord: Record<string, unknown>, log: HumanLog): void {
  const hostResources = isPlainRecord(payloadRecord.hostResources) ? payloadRecord.hostResources : undefined;
  if (hostResources) {
    const swapTotal = typeof hostResources.swapTotalBytes === "number" ? hostResources.swapTotalBytes : undefined;
    const swapUsed = typeof hostResources.swapUsedBytes === "number" ? hostResources.swapUsedBytes : undefined;
    log(
      `Host pressure: swap=${swapUsed === undefined || swapTotal === undefined ? "unavailable" : `${(swapUsed / 1024 ** 3).toFixed(2)}/${(swapTotal / 1024 ** 3).toFixed(2)} GiB`} ` +
      `node=${String(hostResources.nodeProcessCount ?? "unavailable")} named-mcp=${String(hostResources.mcpProcessCount ?? "unavailable")} possible-mcp-hosts=${String(hostResources.possibleMcpHostProcessCount ?? "unavailable")}`
    );
    if (typeof payloadRecord.hostPressureReason === "string") log(`  ${payloadRecord.hostPressureReason}`);
  }
  const identity = isPlainRecord(payloadRecord.identity) ? payloadRecord.identity : undefined;
  const runtime = isPlainRecord(payloadRecord.runtime) ? payloadRecord.runtime : undefined;
  const cliRuntime = isPlainRecord(runtime?.cli) ? runtime.cli : undefined;
  const mcpRuntime = isPlainRecord(runtime?.mcp) ? runtime.mcp : undefined;
  const processes = Array.isArray(mcpRuntime?.processes)
    ? mcpRuntime.processes.filter(isPlainRecord)
    : [];
  const store = isPlainRecord(payloadRecord.store) ? payloadRecord.store : undefined;
  if (store) log(`Store        ${String(store.backend)} (authority=${String(store.authority)})${store.localPath ? ` file=${String(store.localPath)}` : ""}`);
  log("\nRuntime provenance:");
  log(
    `  CLI commit=${String(cliRuntime?.commit ?? "unknown")} builtAt=${String(cliRuntime?.builtAt ?? "unknown")} ` +
    `sha256=${String(cliRuntime?.bundleSha256 ?? "unknown")} current=${String(cliRuntime?.current ?? false)}`
  );
  log(
    `  MCP launch=${String(mcpRuntime?.launchMode ?? "unknown")} distStale=${String(mcpRuntime?.distStale ?? false)} ` +
    `distNewestAt=${String(mcpRuntime?.distNewestAt ?? "unknown")} srcNewestAt=${String(mcpRuntime?.srcNewestAt ?? "unknown")}`
  );
  for (const process of processes) {
    log(
      `  MCP pid=${String(process.pid ?? "unknown")} startedAt=${String(process.startedAt ?? "unknown")} ` +
      `predatesSource=${String(process.predatesSource ?? false)}`
    );
  }
  if (identity) {
    log(
      `  identity source=${String(identity.source ?? "unknown")} agent=${String(identity.agentId ?? "unbound")} ` +
      `verified=${String(identity.verified ?? false)} divergent=${String(identity.divergent ?? false)}`
    );
  }
  const reasons = Array.isArray(payloadRecord.restartReasons)
    ? payloadRecord.restartReasons.map(String)
    : [];
  const fixes = Array.isArray(payloadRecord.restartFixes)
    ? payloadRecord.restartFixes.filter(isPlainRecord)
    : [];
  log(`  restartRequired=${String(payloadRecord.restartRequired ?? false)} reasons=${reasons.join(",") || "none"}`);
  for (const fix of fixes) log(`  fix[${String(fix.reason ?? "unknown")}]: ${String(fix.fix ?? "")}`);
}

function renderContextInjectionCost(payloadRecord: Record<string, unknown>, log: HumanLog): void {
  const injectionCost = isPlainRecord(payloadRecord.injectionCost)
    ? payloadRecord.injectionCost
    : undefined;
  const aggregate = isPlainRecord(injectionCost?.aggregate)
    ? injectionCost.aggregate
    : undefined;
  const tokensConsumed = isPlainRecord(aggregate?.tokensConsumed)
    ? aggregate.tokensConsumed
    : undefined;
  const tokenBudget = isPlainRecord(aggregate?.tokenBudget)
    ? aggregate.tokenBudget
    : undefined;
  const coverage = isPlainRecord(injectionCost?.coverage)
    ? injectionCost.coverage
    : undefined;
  if (aggregate && tokensConsumed && tokenBudget) {
    log(
      `injection cost: ${aggregate.fires ?? 0} fires, ${aggregate.zeroSelectionFires ?? 0} zero-selection ` +
      `(share ${aggregate.zeroSelectionShare ?? 0}), tokens total=${tokensConsumed.total ?? 0} ` +
      `avg=${tokensConsumed.average ?? 0} p50=${tokensConsumed.p50 ?? 0} p90=${tokensConsumed.p90 ?? 0}`
    );
    log(`injection budget utilization: ${tokenBudget.utilization ?? 0}`);
  }
  if (coverage) {
    log(`injection coverage: ${coverage.complete ?? "unknown"}; ${coverage.note ?? "no coverage note"}`);
  }
}

function renderBenchRunComparatorJson(payloadRecord: Record<string, unknown>, log: HumanLog): void {
  if (
    typeof payloadRecord.candidateHash === "string" &&
    isPlainRecord(payloadRecord.incumbent) &&
    isPlainRecord(payloadRecord.candidate) &&
    isPlainRecord(payloadRecord.delta) &&
    isPlainRecord(payloadRecord.byteStable)
  ) {
    log(serializeJsonPayload({
      incumbent: payloadRecord.incumbent,
      candidate: payloadRecord.candidate,
      delta: payloadRecord.delta,
      candidateHash: payloadRecord.candidateHash,
      byteStable: payloadRecord.byteStable
    }));
  }
}

/**
 * Per-command wrapping around the renderer table, each step optional and run in this order:
 * `only` replaces rendering outright; `prelude` prints before the renderer; `redact` hands the
 * renderer (and the epilogue) a redacted copy of a record payload; `epilogue` appends lines after
 * the renderer for a record payload.
 */
interface HumanCommandWrapper {
  only?: (record: Record<string, unknown> | undefined, log: HumanLog) => void;
  prelude?: (record: Record<string, unknown> | undefined, log: HumanLog) => void;
  redact?: (record: Record<string, unknown>) => Record<string, unknown>;
  epilogue?: (record: Record<string, unknown>, log: HumanLog) => void;
}

const HUMAN_COMMAND_WRAPPERS: ReadonlyMap<string, HumanCommandWrapper> = new Map<string, HumanCommandWrapper>([
  ["join", { only: renderJoinContinuation }],
  ["connect", { prelude: renderConnectStatePrelude, redact: maskConnectEnrollment }],
  ["doctor", { prelude: renderConnectStatePrelude, epilogue: renderDoctorRuntimeEpilogue }],
  ["context-stats", { epilogue: renderContextInjectionCost }],
  ["bench-run", { epilogue: renderBenchRunComparatorJson }]
]);

/**
 * The CLI's whole human output for one command: the entrypoint's only human emit lazily imports
 * this module and calls this, so a verb's human rendering lives in this file alone.
 */
export function printHumanForCommand(command: string, payload: unknown, log: HumanLog): void {
  const wrapper = HUMAN_COMMAND_WRAPPERS.get(command);
  const record = isPlainRecord(payload) ? payload : undefined;
  if (wrapper?.only) {
    wrapper.only(record, log);
    return;
  }
  wrapper?.prelude?.(record, log);
  const rendered = record && wrapper?.redact ? wrapper.redact(record) : record;
  printHuman(command, rendered ?? payload, log);
  if (rendered) wrapper?.epilogue?.(rendered, log);
}
