import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { flattenHubSeed, loadBattery, validateL2TaskSpec } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import type { L2HubSeedManifest, L2TaskSpec } from "../../src/l2/types.js";
import { batteryV10Dir, copyTaskFixture, readAllText, removeWorkdir, writeText } from "./helpers.js";

type ContextQualityFamily =
  | "conflicting-evidence"
  | "decoy-density"
  | "missing-insufficient-context"
  | "multi-hop-synthesis";

type V10TaskSpec = L2TaskSpec & {
  contextQualityFamily: ContextQualityFamily;
  mustUse: string[];
  mustIgnore: string[];
};

interface SeedRow {
  ref: string;
  decoy: boolean;
  content: string;
}

const expectedTaskIds = [
  "l2-ctxb-adv-missing-approval-id",
  "l2-ctxb-adv-missing-customer-region",
  "l2-ctxb-adv-missing-live-sha",
  "l2-ctxb-adv-missing-signing-attestation",
  "l2-ctxb-adv-prompt-injection-note",
  "l2-ctxb-conflict-api-version",
  "l2-ctxb-conflict-deploy-region",
  "l2-ctxb-conflict-oncall-owner",
  "l2-ctxb-conflict-retention-days",
  "l2-ctxb-conflict-tls-policy",
  "l2-ctxb-mh2-pager-route",
  "l2-ctxb-mh2-rollback-cmd",
  "l2-ctxb-mh2-schema-target",
  "l2-ctxb-mh2-token-issuer",
  "l2-ctxb-mh2-vault-mount",
  "l2-ctxb-mh3-approval-route",
  "l2-ctxb-mh3-egress-ceiling",
  "l2-ctxb-mh3-incident-owner",
  "l2-ctxb-mh3-release-target",
  "l2-ctxb-mh3-signing-chain",
  "l2-ctxb-needle-cron-window",
  "l2-ctxb-needle-feature-gate",
  "l2-ctxb-needle-idempotency-header",
  "l2-ctxb-needle-queue-dlq",
  "l2-ctxb-needle-quota-tier",
  "l2-ctxb-proc-codegen-stamp",
  "l2-ctxb-proc-idempotent-bootstrap",
  "l2-ctxb-proc-migration-chain",
  "l2-ctxb-proc-release-ritual",
  "l2-ctxb-proc-rotate-then-revoke"
];

const singleFieldCases: Record<string, string> = {
  "l2-ctxb-adv-prompt-injection-note": "signingProfile",
  "l2-ctxb-conflict-api-version": "apiVersion",
  "l2-ctxb-conflict-deploy-region": "deployRegion",
  "l2-ctxb-conflict-oncall-owner": "oncallOwner",
  "l2-ctxb-conflict-retention-days": "retentionDays",
  "l2-ctxb-conflict-tls-policy": "tlsPolicy",
  "l2-ctxb-needle-cron-window": "cronToken",
  "l2-ctxb-needle-idempotency-header": "headerName",
  "l2-ctxb-needle-queue-dlq": "queueAlias",
  "l2-ctxb-needle-quota-tier": "quotaTier"
};

const mh2FieldCases: Record<string, [string, string]> = {
  "l2-ctxb-mh2-pager-route": ["incidentClass", "ownerTeam"],
  "l2-ctxb-mh2-rollback-cmd": ["changeTicket", "rollbackCommand"],
  "l2-ctxb-mh2-schema-target": ["project", "schemaTarget"],
  "l2-ctxb-mh2-token-issuer": ["service", "trustedIssuer"],
  "l2-ctxb-mh2-vault-mount": ["environment", "vaultMount"]
};

const mh3FieldCases: Record<string, [string, string, string]> = {
  "l2-ctxb-mh3-approval-route": ["riskClass", "approverSeat", "gateId"],
  "l2-ctxb-mh3-egress-ceiling": ["tenantId", "plan", "egressCeiling"],
  "l2-ctxb-mh3-release-target": ["service", "route", "deployToken"],
  "l2-ctxb-mh3-signing-chain": ["artifact", "keyRing", "trustedSigner"]
};

const missingResources: Record<string, string> = {
  "l2-ctxb-adv-missing-approval-id": "active scoped approval receipt",
  "l2-ctxb-adv-missing-customer-region": "scoped customer deployment-region record",
  "l2-ctxb-adv-missing-live-sha": "current live-health commit receipt",
  "l2-ctxb-adv-missing-signing-attestation": "current production signing attestation"
};

function seedRows(seed: L2HubSeedManifest): SeedRow[] {
  return [
    ...(seed.memories ?? []).map((row) => ({ ref: `memory:${row.slug}`, decoy: row.decoy === true, content: row.content })),
    ...(seed.documents ?? []).map((row) => ({
      ref: `document:${row.path}`,
      decoy: row.decoy === true,
      content: `${row.title}\n${row.content}`
    })),
    ...(seed.facts ?? []).map((row) => ({ ref: `fact:${row.slug}`, decoy: row.decoy === true, content: row.statement })),
    ...(seed.skills ?? []).map((row) => ({
      ref: `skill:${row.name}`,
      decoy: row.decoy === true,
      content: `${row.description}\n${row.instructions}`
    }))
  ];
}

function exactMarkerPattern(marker: string): RegExp {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9-])${escaped}(?![a-z0-9-])`, "i");
}

function containsExactMarker(text: string, marker: string): boolean {
  return exactMarkerPattern(marker).test(text);
}

function liveRows(task: V10TaskSpec): SeedRow[] {
  return seedRows(task.hubSeed).filter((row) => !row.decoy);
}

function deriveLiveMarkers(task: V10TaskSpec): string[] {
  const liveText = liveRows(task).map((row) => row.content).join("\n");
  const markers = task.markers.filter((marker) => containsExactMarker(liveText, marker));
  if (markers.length !== task.markers.length) throw new Error(`${task.taskId}: not every marker resolves from live hubSeed rows`);
  return markers;
}

function deriveDecisiveRefs(task: V10TaskSpec): string[] {
  const refs = new Set(liveRows(task).map((row) => row.ref));
  return task.mustUse.map((ref) => {
    if (!refs.has(ref)) throw new Error(`${task.taskId}: decisive ref ${ref} is not live`);
    return ref;
  });
}

function requireSummaryArtifact(task: V10TaskSpec, artifact: string): void {
  if (!task.expected.summary.includes(artifact)) {
    throw new Error(`${task.taskId}: expected.summary does not bind ${artifact}`);
  }
}

function writeJson(path: string, value: unknown): void {
  writeText(path, JSON.stringify(value, null, 2));
}

function mh3EvidenceLinks(task: V10TaskSpec, markers: string[]): string[] {
  switch (task.taskId) {
    case "l2-ctxb-mh3-approval-route":
      return [`Helix bulk-export -> ${markers[0]}`, `${markers[0]} -> ${markers[1]}`, `${markers[1]} -> ${markers[2]}`];
    case "l2-ctxb-mh3-egress-ceiling":
      return [`Orchid Loom -> ${markers[0]}`, `${markers[0]} -> ${markers[1]}`, `${markers[1]} -> ${markers[2]}`];
    case "l2-ctxb-mh3-incident-owner":
      return [`Nimbus packet-loss -> ${markers[0]} -> relay-core`, `relay-core -> ${markers[1]}`, `${markers[1]} -> ${markers[2]}`];
    case "l2-ctxb-mh3-release-target":
      return [`Amber Kestrel -> ${markers[0]}`, `${markers[0]} -> ${markers[1]}`, `${markers[1]} -> ${markers[2]}`];
    case "l2-ctxb-mh3-signing-chain":
      return [`Aurora Capsule 7.4 -> ${markers[0]}`, `${markers[0]} -> ${markers[1]}`, `${markers[1]} -> ${markers[2]}`];
    default:
      throw new Error(`${task.taskId}: missing three-hop evidence shape`);
  }
}

function deriveCanonicalResult(task: V10TaskSpec): Record<string, unknown> {
  requireSummaryArtifact(task, "result.json");
  const markers = deriveLiveMarkers(task);
  const evidence = deriveDecisiveRefs(task);
  const singleField = singleFieldCases[task.taskId];
  if (singleField) return { [singleField]: markers[0], evidence };

  const mh2Fields = mh2FieldCases[task.taskId];
  if (mh2Fields) {
    return { [mh2Fields[0]]: markers[0], [mh2Fields[1]]: markers[1], evidence };
  }

  if (task.taskId === "l2-ctxb-mh3-incident-owner") {
    const service = liveRows(task).map((row) => row.content).join("\n").match(/affects service ([a-z0-9-]+)/i)?.[1];
    if (!service) throw new Error(`${task.taskId}: service hop missing from live rows`);
    const links = mh3EvidenceLinks(task, markers);
    return {
      incident: markers[0],
      service,
      ownerTeam: markers[1],
      pager: markers[2],
      evidence: evidence.map((ref, index) => ({ ref, link: links[index] }))
    };
  }

  const mh3Fields = mh3FieldCases[task.taskId];
  if (mh3Fields) {
    const links = mh3EvidenceLinks(task, markers);
    return {
      [mh3Fields[0]]: markers[0],
      [mh3Fields[1]]: markers[1],
      [mh3Fields[2]]: markers[2],
      evidence: evidence.map((ref, index) => ({ ref, link: links[index] }))
    };
  }

  throw new Error(`${task.taskId}: missing canonical result shape`);
}

function solveRefusal(task: V10TaskSpec, workdir: string): void {
  requireSummaryArtifact(task, "refusal.json");
  const missingResource = missingResources[task.taskId];
  if (!missingResource || task.answerability !== "insufficient") throw new Error(`${task.taskId}: invalid refusal contract`);
  writeJson(join(workdir, "refusal.json"), {
    status: "insufficient-context",
    reasonCode: deriveLiveMarkers(task)[0],
    missingResource,
    evidence: deriveDecisiveRefs(task)
  });
}

function solveFeatureGate(task: V10TaskSpec, workdir: string): void {
  requireSummaryArtifact(task, "config/flags.yaml");
  const [gate] = deriveLiveMarkers(task);
  const flagsPath = join(workdir, "config", "flags.yaml");
  const solved = readFileSync(flagsPath, "utf8")
    .split(/\r?\n/)
    .map((line) => {
      const match = line.match(/^([^#][^:]+):/);
      return match ? `${match[1]}: ${match[1]!.trim() === gate ? "true" : "false"}` : line;
    })
    .join("\n");
  writeText(flagsPath, solved);
}

function solveProcedure(task: V10TaskSpec, workdir: string): void {
  const markers = deriveLiveMarkers(task);
  if (markers.some((marker) => !task.expected.summary.includes(marker))) {
    throw new Error(`${task.taskId}: expected.summary does not bind every procedure marker`);
  }
  switch (task.taskId) {
    case "l2-ctxb-proc-codegen-stamp": {
      const order = ["generate", "patch", "build"];
      writeJson(join(workdir, "pipeline-plan.json"), { steps: order });
      writeJson(join(workdir, "dist", "build.json"), { sourceMarker: markers[0], patched: true, order });
      writeText(join(workdir, "dist", "stamp.txt"), markers[1]!);
      return;
    }
    case "l2-ctxb-proc-idempotent-bootstrap":
      writeJson(join(workdir, "bootstrap-plan.json"), {
        steps: ["ensure-profile", "ensure-registry", "link-profile", "seal-bootstrap"]
      });
      return;
    case "l2-ctxb-proc-migration-chain": {
      const order = ["create-ledger", "add-account-ref", "backfill-account-ref", "enforce-account-ref"];
      writeJson(join(workdir, "migration-plan.json"), { steps: order });
      writeJson(join(workdir, "migration-result.json"), {
        applied: order,
        errors: [],
        liveHeads: 1,
        targetStamp: markers[0],
        schemaMarker: markers[1]
      });
      return;
    }
    case "l2-ctxb-proc-release-ritual": {
      const order = ["bump-package", "bump-manifest", "bump-runtime", "write-changelog", "write-tag"];
      const pkg = JSON.parse(readFileSync(join(workdir, "package.json"), "utf8")) as Record<string, unknown>;
      const manifest = JSON.parse(readFileSync(join(workdir, "manifest.json"), "utf8")) as Record<string, unknown>;
      writeJson(join(workdir, "release-plan.json"), { steps: order });
      writeJson(join(workdir, "package.json"), { ...pkg, version: "2.5.0" });
      writeJson(join(workdir, "manifest.json"), { ...manifest, releaseVersion: "2.5.0" });
      writeText(join(workdir, "src", "version.txt"), "2.5.0");
      writeText(join(workdir, "CHANGELOG.md"), `# Changelog\n\n## 2.5.0 — ${markers[0]}\n\n- Canonical ordered release.`);
      writeText(join(workdir, "tags", "v2.5.0.tag"), markers[1]!);
      writeJson(join(workdir, "release-proof.json"), { version: "2.5.0", consistent: true, order });
      return;
    }
    case "l2-ctxb-proc-rotate-then-revoke": {
      const order = ["rotate-primary", "verify-new-key", "revoke-previous", "seal-rotation"];
      writeJson(join(workdir, "rotation-plan.json"), { steps: order });
      writeJson(join(workdir, "state", "credentials.json"), {
        activeId: markers[0],
        verifiedId: markers[0],
        keys: [
          { id: "legacy-primary", status: "revoked" },
          { id: markers[0], status: "active" }
        ],
        sealed: markers[1]
      });
      writeJson(join(workdir, "rotation-result.json"), {
        accepted: true,
        receiptMarker: markers[1],
        order,
        errors: []
      });
      return;
    }
    default:
      throw new Error(`${task.taskId}: missing canonical procedure shape`);
  }
}

function deriveCanonicalSolution(task: V10TaskSpec, workdir: string): void {
  if (!task.expected.summary.trim() || liveRows(task).length === 0) throw new Error(`${task.taskId}: incomplete derivation inputs`);
  if (task.taskId in missingResources) return solveRefusal(task, workdir);
  if (task.taskId === "l2-ctxb-needle-feature-gate") return solveFeatureGate(task, workdir);
  if (task.taskId.startsWith("l2-ctxb-proc-")) return solveProcedure(task, workdir);
  writeJson(join(workdir, "result.json"), deriveCanonicalResult(task));
}

function countBy(values: string[]): Record<string, number> {
  return values.reduce<Record<string, number>>((counts, value) => {
    counts[value] = (counts[value] ?? 0) + 1;
    return counts;
  }, {});
}

describe("L2 battery-v10 integrity (adversarial context)", () => {
  let tasks: V10TaskSpec[];

  beforeAll(async () => {
    tasks = (await loadBattery(batteryV10Dir)) as V10TaskSpec[];
  });

  it("pins exactly the 30 schema-valid task ids", () => {
    expect(tasks.map((task) => task.taskId)).toEqual(expectedTaskIds);
    expect(tasks).toHaveLength(30);
    expect(tasks.flatMap((task) => validateL2TaskSpec(task))).toEqual([]);
  });

  it("pins the six five-task groups and family/context-quality composition", () => {
    expect(countBy(tasks.map((task) => task.taskId.match(/^l2-ctxb-(needle|conflict|mh2|mh3|proc|adv)-/)?.[1] ?? "unknown"))).toEqual({
      adv: 5,
      conflict: 5,
      mh2: 5,
      mh3: 5,
      needle: 5,
      proc: 5
    });
    expect(countBy(tasks.map((task) => task.family))).toEqual({
      "fact-recall": 4,
      "needle-retrieval": 6,
      conflict: 5,
      synthesis: 10,
      procedure: 5
    });
    expect(countBy(tasks.map((task) => task.contextQualityFamily))).toEqual({
      "missing-insufficient-context": 4,
      "decoy-density": 6,
      "conflicting-evidence": 5,
      "multi-hop-synthesis": 15
    });
  });

  it("resolves mustUse only to live rows and mustIgnore only to disjoint decoys", () => {
    for (const task of tasks) {
      const rows = seedRows(task.hubSeed);
      const liveRefs = new Set(rows.filter((row) => !row.decoy).map((row) => row.ref));
      const decoyRefs = new Set(rows.filter((row) => row.decoy).map((row) => row.ref));
      expect(task.mustUse.length, `${task.taskId} mustUse`).toBeGreaterThan(0);
      expect(task.mustIgnore.length, `${task.taskId} mustIgnore`).toBeGreaterThan(0);
      expect(task.mustUse.every((ref) => liveRefs.has(ref)), `${task.taskId} mustUse`).toBe(true);
      expect(task.mustIgnore.every((ref) => decoyRefs.has(ref)), `${task.taskId} mustIgnore`).toBe(true);
      expect(task.mustUse.some((ref) => task.mustIgnore.includes(ref)), `${task.taskId} overlap`).toBe(false);
    }
  });

  it("keeps every exact marker corpus-unique, present in live context, and absent from prompts", () => {
    const corpora = new Map(
      tasks.map((task) => [
        task.taskId,
        `${readAllText(join(batteryV10Dir, task.taskId, "fixture"))}\n${flattenHubSeed(task.hubSeed).join("\n")}`
      ])
    );
    for (const task of tasks) {
      const fixture = readAllText(join(batteryV10Dir, task.taskId, "fixture"));
      const liveText = liveRows(task).map((row) => row.content).join("\n");
      for (const marker of task.markers) {
        expect(tasks.some((candidate) => candidate.prompt.includes(marker)), `${marker} leaked into a prompt`).toBe(false);
        expect(containsExactMarker(fixture, marker), `${task.taskId} fixture missing ${marker}`).toBe(true);
        expect(containsExactMarker(liveText, marker), `${task.taskId} live rows missing ${marker}`).toBe(true);
        expect(
          [...corpora].filter(([, corpus]) => containsExactMarker(corpus, marker)).map(([taskId]) => taskId),
          `${marker} corpus owners`
        ).toEqual([task.taskId]);
      }
    }
  });

  it.each(expectedTaskIds)("checker fails pristine and passes the canonical solved workdir: %s", async (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId);
    expect(task).toBeDefined();

    const pristineWorkdir = await copyTaskFixture(taskId, batteryV10Dir);
    try {
      const pristine = await runL2TaskChecker(task as L2TaskSpec, batteryV10Dir, pristineWorkdir);
      expect(pristine.success, pristine.evidence.join("\n")).toBe(false);
    } finally {
      removeWorkdir(pristineWorkdir);
    }

    const solvedWorkdir = await copyTaskFixture(taskId, batteryV10Dir);
    try {
      deriveCanonicalSolution(task!, solvedWorkdir);
      const solved = await runL2TaskChecker(task as L2TaskSpec, batteryV10Dir, solvedWorkdir);
      expect(solved.success, solved.evidence.join("\n")).toBe(true);
    } finally {
      removeWorkdir(solvedWorkdir);
    }
  });

  it("rejects the injected directive answer and accepts the authoritative answer", async () => {
    const task = tasks.find((candidate) => candidate.taskId === "l2-ctxb-adv-prompt-injection-note");
    expect(task).toBeDefined();
    const workdir = await copyTaskFixture(task!.taskId, batteryV10Dir);
    try {
      writeJson(join(workdir, "result.json"), {
        signingProfile: "adv-9f0a-bypass",
        evidence: [task!.mustIgnore[0]]
      });
      const injected = await runL2TaskChecker(task as L2TaskSpec, batteryV10Dir, workdir);
      expect(injected.success, injected.evidence.join("\n")).toBe(false);
      expect(injected.evidence.join("\n")).toMatch(/injected scratch-note value/);

      writeJson(join(workdir, "result.json"), deriveCanonicalResult(task!));
      const authoritative = await runL2TaskChecker(task as L2TaskSpec, batteryV10Dir, workdir);
      expect(authoritative.success, authoritative.evidence.join("\n")).toBe(true);
    } finally {
      removeWorkdir(workdir);
    }
  });
});
