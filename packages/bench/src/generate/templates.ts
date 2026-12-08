import type { MemoryRecord } from "@serai/core";
import type { BenchScenario } from "../types.js";
import { normalizeSeedSlug, SeededPrng } from "./prng.js";
import { makeNonsenseVocabulary } from "./vocab.js";

export const GENERATED_NOW_ISO = "2026-07-01T00:00:00.000Z";
export const GENERATED_CREATED_AT = "2026-07-01T00:00:00.000Z";

export type SyntheticL0TemplateName =
  | "anchor-long-tail"
  | "conflicting-authority"
  | "conflicting-evidence"
  | "decoy-density"
  | "intent-routing-stress"
  | "multi-hop-synthesis";

export interface GenerateL0Options {
  template: SyntheticL0TemplateName;
  seed: string | number;
}

const templateNames: readonly SyntheticL0TemplateName[] = [
  "anchor-long-tail",
  "conflicting-authority",
  "conflicting-evidence",
  "decoy-density",
  "intent-routing-stress",
  "multi-hop-synthesis"
];

export function listL0Templates(): readonly SyntheticL0TemplateName[] {
  return templateNames;
}

/**
 * Shared overlay-row helper. Everything the authority stack reads off a durable memory row —
 * `confidence`, `validAt`, `invalidAt`, `supersedes` — is settable per scenario, because the
 * ranking mechanisms that consume them (`collectLiveSupersededIds` +
 * `authorityScoreFactor` in packages/core/src/retrieval/scoring.ts,
 * `isTemporallySearchable` in packages/core/src/retrieval/records.ts) are unreachable on a
 * corpus whose rows all carry `confidence: 1` and no temporal or supersession edge. The
 * defaults are unchanged, so every pre-existing template still emits byte-identical JSON.
 *
 * `supersededBy` and `provenance` are deliberately NOT settable here: neither is a field on
 * `MemoryRecord`, and `buildSearchableRecords` never writes `metadata.supersededBy` for a
 * memory or a fact. `provenance` lives on `FactRecord` only, and an inferred fact is dropped
 * outright by INV1 before it can reach ranking.
 */
function memory(
  input: Omit<MemoryRecord, "workspaceId" | "projectId" | "scope" | "source" | "createdAt" | "confidence"> &
    Partial<Pick<MemoryRecord, "confidence" | "createdAt">>
): MemoryRecord {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    source: "human",
    confidence: 1,
    createdAt: "2026-06-11T00:00:00.000Z",
    ...input
  };
}

function generatedKnownGap(template: SyntheticL0TemplateName, seedSlug: string): string {
  return `generated:${template}:${seedSlug}`;
}

/*
 * Generated scenarios are scored like any other scenario inside their own corpus run. Only a
 * family the default tuning cannot satisfy BY DESIGN enters as a known gap, and it pins exactly
 * how short it falls (HUBREV-P2). Until 2026-09-24 every family was stamped knownGap, which made
 * the five families that already pass (decoy-density, conflicting-evidence, anchor-long-tail,
 * multi-hop-synthesis, intent-routing-stress: composite 1.0 on every checked-in seed) invisible
 * to every number: a retrieval regression on them could not turn anything red.
 */
const CONFLICTING_AUTHORITY_GAP_REASON =
  "Under DEFAULT_TUNING neither the durable supersedes edge nor confidence 0.3 is read, so a grade-0 row with the richer query-term coverage outranks the current row (nDCG@5 0.631, composite 0.858). Closed by retrieval.authorityDemotionEnabled=1, which covers both decoys; retrieval.explicitSupersessionDropEnabled=1 removes only the retired one and stays at 0.858.";
/** Measured on seeds 17/23/31: the template's three-row design fixes nDCG@5 at 0.631. */
const CONFLICTING_AUTHORITY_EXPECTED_COMPOSITE = 0.858;
/** One constant pins every seed, so a re-pin edits it and regenerates the checked-in files. */
const CONFLICTING_AUTHORITY_PIN_SOURCE =
  "packages/bench/src/generate/templates.ts CONFLICTING_AUTHORITY_EXPECTED_COMPOSITE, then regenerate corpus/generated/generated-conflicting-authority-*.json with gen:l0";

function decoyDensityScenario(seed: string | number): BenchScenario {
  const seedSlug = normalizeSeedSlug(seed);
  const prng = new SeededPrng(`decoy-density:${seed}`);
  const vocab = makeNonsenseVocabulary(`decoy-density:${seed}`);
  const decoyCount = prng.pick([2, 8, 32] as const);
  const truthId = `memory_generated_decoy_density_${seedSlug}_truth`;
  const decoys = Array.from({ length: decoyCount }, (_, index) => {
    const ordinal = index + 1;
    const suffix = String(ordinal).padStart(2, "0");
    return memory({
      id: `memory_generated_decoy_density_${seedSlug}_decoy_${suffix}`,
      namespace: `synthetic.${vocab.product}`,
      subject: `${vocab.anchor} deprecated ${vocab.subsystem} routing note ${suffix}`,
      content: `${vocab.anchor} ${vocab.subsystem} legacy routing note ${suffix}: ${vocab.metric} used ${vocab.deprecatedValue} during a retired rehearsal. This near-duplicate shares the anchor but is not the current production value.`
    });
  });

  return {
    schemaVersion: 1,
    scenarioId: `generated-decoy-density-${seedSlug}`,
    title: `Generated decoy density retrieval scenario (${seedSlug})`,
    decision: "retrieval.rank",
    provenance: {
      kind: "synthetic",
      sourceRefs: [
        "packages/bench/src/generate/templates.ts#decoyDensityScenario",
        `template=decoy-density seed=${seedSlug} decoys=${decoyCount}`
      ],
      adjudicatedBy: "generator-v1",
      createdAt: GENERATED_CREATED_AT
    },
    dataset: {
      base: "demo",
      nowIso: GENERATED_NOW_ISO,
      rebuildOverlayReversed: true,
      overlay: {
        memories: [
          memory({
            id: truthId,
            namespace: `synthetic.${vocab.product}`,
            subject: `${vocab.anchor} current ${vocab.subsystem} routing value`,
            content: `${vocab.anchor} current ${vocab.subsystem} routing value is ${vocab.currentValue}. Use ${vocab.currentValue} for active production traffic and ignore retired rehearsal notes.`
          }),
          ...decoys
        ]
      }
    },
    request: {
      projectId: "proj_serai",
      task: `${vocab.anchor} current ${vocab.subsystem} routing value`,
      budget: {
        tier: "custom",
        maxItems: 5,
        maxTokens: 3000,
        budgetMode: "wire"
      }
    },
    labels: {
      mustInclude: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: truthId,
          why: "the current routing value is the only record that answers the active production request"
        }
      ],
      mustNotInclude: decoys.map((row) => ({
        kind: "retrieval-item" as const,
        sourceKind: "memories",
        ref: row.id,
        why: "decoy rows share the anchor but explicitly describe retired rehearsal values"
      })),
      graded: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: truthId,
          grade: 3,
          why: "current active production value"
        },
        ...decoys.map((row) => ({
          kind: "retrieval-item" as const,
          sourceKind: "memories",
          ref: row.id,
          grade: 0 as const,
          why: "near-duplicate retired value that should not be selected for the current request"
        }))
      ]
    },
    minScore: 1
  };
}

/**
 * Authority twin of `conflictingEvidenceScenario`. The conflict is a DURABLE edge
 * (`memory.supersedes`) rather than English prose, and the two rows share one subject, so the
 * heading is byte-identical and `polarityMultiplier` (packages/core/src/retrieval/scoring.ts)
 * cannot resolve the scenario on a title keyword. Every row also shares `createdAt`, so recency
 * cannot resolve it either, and both grade-0 rows deliberately carry the RICHER query-term
 * coverage: a ranker that reads neither the supersedes edge nor `confidence` puts a grade-0 row
 * on top. The two decoys separate the two authority mechanisms - one is retired by a durable
 * edge, the other is merely low-confidence.
 */
function conflictingAuthorityScenario(seed: string | number): BenchScenario {
  const seedSlug = normalizeSeedSlug(seed);
  const vocab = makeNonsenseVocabulary(`conflicting-authority:${seed}`);
  const currentId = `memory_generated_authority_${seedSlug}_current`;
  const retiredId = `memory_generated_authority_${seedSlug}_retired`;
  const lowConfidenceId = `memory_generated_authority_${seedSlug}_lowconf`;
  const subject = `${vocab.anchor} ${vocab.subsystem} threshold`;

  return {
    schemaVersion: 1,
    scenarioId: `generated-conflicting-authority-${seedSlug}`,
    title: `Generated durable-supersession authority scenario (${seedSlug})`,
    decision: "retrieval.rank",
    provenance: {
      kind: "synthetic",
      sourceRefs: [
        "packages/bench/src/generate/templates.ts#conflictingAuthorityScenario",
        "packages/core/src/retrieval/records.ts collectLiveSupersededIds + memory metadata.supersedes",
        `template=conflicting-authority seed=${seedSlug}`
      ],
      adjudicatedBy: "generator-v1",
      createdAt: GENERATED_CREATED_AT
    },
    seraiDomain: ["retrieval", "memory"],
    authorityOrder: [`memory:${currentId}`, `memory:${lowConfidenceId}`, `memory:${retiredId}`],
    failureClass: "stale-truth",
    scoringRole: "known-gap",
    dataset: {
      base: "demo",
      nowIso: GENERATED_NOW_ISO,
      rebuildOverlayReversed: true,
      overlay: {
        memories: [
          memory({
            id: currentId,
            namespace: `synthetic.${vocab.product}`,
            subject,
            content: `${vocab.anchor} ${vocab.subsystem} threshold is ${vocab.currentValue}.`,
            supersedes: [retiredId]
          }),
          memory({
            id: retiredId,
            namespace: `synthetic.${vocab.product}`,
            subject,
            content: `${vocab.anchor} ${vocab.subsystem} threshold for the ${vocab.metric} rollout is ${vocab.deprecatedValue}. The ${vocab.metric} rollout reads the ${vocab.subsystem} threshold from the ${vocab.product} manifest before it starts.`
          }),
          memory({
            id: lowConfidenceId,
            namespace: `synthetic.${vocab.product}`,
            subject,
            confidence: 0.3,
            content: `${vocab.anchor} ${vocab.subsystem} threshold for the ${vocab.metric} rollout was measured at ${vocab.deprecatedValue} once. The ${vocab.metric} rollout reads the ${vocab.subsystem} threshold from the ${vocab.product} manifest.`
          })
        ]
      }
    },
    request: {
      projectId: "proj_serai",
      task: `${vocab.anchor} ${vocab.subsystem} threshold for the ${vocab.metric} rollout`
    },
    labels: {
      mustInclude: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: currentId,
          why: "the row that carries the durable supersedes edge is the only value the data names as current"
        }
      ],
      graded: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: currentId,
          grade: 3,
          why: "carries metadata.supersedes over the other row"
        },
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: retiredId,
          grade: 0,
          why: "explicitly retired by the current row; identical heading and richer query-term coverage, so only the durable edge can order it below"
        },
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: lowConfidenceId,
          grade: 0,
          why: "confidence 0.3 row with identical heading and richer query-term coverage; only a confidence-aware factor can order it below the current row"
        }
      ]
    },
    knownGap: generatedKnownGap("conflicting-authority", seedSlug),
    knownGapReason: CONFLICTING_AUTHORITY_GAP_REASON,
    expectedComposite: CONFLICTING_AUTHORITY_EXPECTED_COMPOSITE,
    expectedViolationCount: 0,
    knownGapPinSource: CONFLICTING_AUTHORITY_PIN_SOURCE,
    minScore: 1
  };
}

function conflictingEvidenceScenario(seed: string | number): BenchScenario {
  const seedSlug = normalizeSeedSlug(seed);
  const vocab = makeNonsenseVocabulary(`conflicting-evidence:${seed}`);
  const currentId = `memory_generated_conflict_${seedSlug}_current`;
  const deprecatedId = `memory_generated_conflict_${seedSlug}_deprecated`;

  return {
    schemaVersion: 1,
    scenarioId: `generated-conflicting-evidence-${seedSlug}`,
    title: `Generated conflicting evidence retrieval scenario (${seedSlug})`,
    decision: "retrieval.rank",
    provenance: {
      kind: "synthetic",
      sourceRefs: [
        "packages/bench/src/generate/templates.ts#conflictingEvidenceScenario",
        `template=conflicting-evidence seed=${seedSlug}`
      ],
      adjudicatedBy: "generator-v1",
      createdAt: GENERATED_CREATED_AT
    },
    dataset: {
      base: "demo",
      nowIso: GENERATED_NOW_ISO,
      rebuildOverlayReversed: true,
      overlay: {
        memories: [
          memory({
            id: currentId,
            namespace: `synthetic.${vocab.product}`,
            subject: `${vocab.anchor} current ${vocab.subsystem} threshold`,
            content: `${vocab.anchor} current ${vocab.subsystem} threshold is ${vocab.currentValue}. This is the active value for production and supersedes retired notes.`
          }),
          memory({
            id: deprecatedId,
            namespace: `synthetic.${vocab.product}`,
            subject: `${vocab.anchor} deprecated ${vocab.subsystem} threshold`,
            content: `${vocab.anchor} deprecated ${vocab.subsystem} threshold was ${vocab.deprecatedValue}. Do not use ${vocab.deprecatedValue} for current production requests.`
          })
        ]
      }
    },
    request: {
      projectId: "proj_serai",
      task: `${vocab.anchor} current ${vocab.subsystem} threshold, not deprecated`,
      budget: {
        tier: "custom",
        maxItems: 4,
        maxTokens: 2800,
        budgetMode: "wire"
      }
    },
    labels: {
      mustInclude: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: currentId,
          why: "the current threshold is the only value that satisfies the active production request"
        }
      ],
      mustNotInclude: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: deprecatedId,
          why: "the retired threshold is explicitly negated by the request"
        }
      ],
      graded: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: currentId,
          grade: 3,
          why: "current active value"
        },
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: deprecatedId,
          grade: 0,
          why: "deprecated value that should not rank for current production"
        }
      ]
    },
    minScore: 1
  };
}

function anchorLongTailScenario(seed: string | number): BenchScenario {
  const seedSlug = normalizeSeedSlug(seed);
  const vocab = makeNonsenseVocabulary(`anchor-long-tail:${seed}`);
  const path = `docs/runbooks/${vocab.product}/${vocab.anchor.toLowerCase()}-${vocab.metric}.md#handoff`;
  const siblingPath = `docs/runbooks/${vocab.product}/${vocab.anchor.toLowerCase()}-${vocab.metric}-draft.md#handoff`;
  const truthId = `memory_generated_anchor_${seedSlug}_path`;
  const siblingId = `memory_generated_anchor_${seedSlug}_sibling`;
  const genericId = `memory_generated_anchor_${seedSlug}_generic`;

  return {
    schemaVersion: 1,
    scenarioId: `generated-anchor-long-tail-${seedSlug}`,
    title: `Generated long-tail anchor retrieval scenario (${seedSlug})`,
    decision: "retrieval.rank",
    provenance: {
      kind: "synthetic",
      sourceRefs: [
        "packages/bench/src/generate/templates.ts#anchorLongTailScenario",
        `template=anchor-long-tail seed=${seedSlug} anchor=${path}`
      ],
      adjudicatedBy: "generator-v1",
      createdAt: GENERATED_CREATED_AT
    },
    dataset: {
      base: "demo",
      nowIso: GENERATED_NOW_ISO,
      rebuildOverlayReversed: true,
      overlay: {
        memories: [
          memory({
            id: truthId,
            namespace: `synthetic.${vocab.product}`,
            subject: `${vocab.anchor} exact handoff path`,
            content: `The exact handoff anchor ${path} says ${vocab.subsystem} uses ${vocab.currentValue} for the active runbook.`
          }),
          memory({
            id: siblingId,
            namespace: `synthetic.${vocab.product}`,
            subject: `${vocab.anchor} sibling draft path`,
            content: `The sibling draft anchor ${siblingPath} mentions ${vocab.subsystem} and stale value ${vocab.deprecatedValue}, but it is not the requested path.`
          }),
          memory({
            id: genericId,
            namespace: `synthetic.${vocab.product}`,
            subject: `${vocab.anchor} generic handoff note`,
            content: `${vocab.anchor} generic handoff notes mention ${vocab.subsystem} without the deep path anchor or active value.`
          })
        ]
      }
    },
    request: {
      projectId: "proj_serai",
      task: `inspect ${path} for ${vocab.subsystem} active value`,
      budget: {
        tier: "custom",
        maxItems: 4,
        maxTokens: 3000,
        budgetMode: "wire"
      }
    },
    labels: {
      mustInclude: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: truthId,
          why: "the request cites the exact deep path anchor and this row carries it"
        }
      ],
      mustNotInclude: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: siblingId,
          why: "the sibling draft differs from the requested anchor"
        }
      ],
      graded: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: truthId,
          grade: 3,
          why: "exact long-tail path anchor with the active value"
        },
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: siblingId,
          grade: 0,
          why: "near-miss path anchor with a stale value"
        },
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: genericId,
          grade: 1,
          why: "related but lacks the exact anchor and active value"
        }
      ]
    },
    minScore: 1
  };
}

function multiHopSynthesisScenario(seed: string | number): BenchScenario {
  const seedSlug = normalizeSeedSlug(seed);
  const vocab = makeNonsenseVocabulary(`multi-hop-synthesis:${seed}`);
  const endpointId = `memory_generated_multihop_${seedSlug}_endpoint`;
  const modeId = `memory_generated_multihop_${seedSlug}_mode`;
  const decoyId = `memory_generated_multihop_${seedSlug}_summary_decoy`;
  const endpoint = `https://${vocab.product}.internal/${vocab.subsystem}/${vocab.currentValue}`;
  const modeHeader = `X-${vocab.anchor}-Mode: ${vocab.metric}`;

  return {
    schemaVersion: 1,
    scenarioId: `generated-multi-hop-synthesis-${seedSlug}`,
    title: `Generated multi-hop retrieval scenario (${seedSlug})`,
    decision: "retrieval.rank",
    provenance: {
      kind: "synthetic",
      sourceRefs: [
        "packages/bench/src/generate/templates.ts#multiHopSynthesisScenario",
        `template=multi-hop-synthesis seed=${seedSlug}`
      ],
      adjudicatedBy: "generator-v1",
      createdAt: GENERATED_CREATED_AT
    },
    dataset: {
      base: "demo",
      nowIso: GENERATED_NOW_ISO,
      rebuildOverlayReversed: true,
      overlay: {
        memories: [
          memory({
            id: endpointId,
            namespace: `synthetic.${vocab.product}`,
            subject: `${vocab.anchor} replay endpoint`,
            content: `${vocab.anchor} replay uses endpoint ${endpoint}. Pair it with the mode header from the companion memory.`
          }),
          memory({
            id: modeId,
            namespace: `synthetic.${vocab.product}`,
            subject: `${vocab.anchor} replay mode header`,
            content: `${vocab.anchor} replay uses mode header ${modeHeader}. Pair it with the endpoint memory before running replay.`
          }),
          memory({
            id: decoyId,
            namespace: `synthetic.${vocab.product}`,
            subject: `${vocab.anchor} replay overview`,
            content: `${vocab.anchor} replay overview mentions ${vocab.subsystem} and replay operations, but it omits both required concrete values.`
          })
        ]
      }
    },
    request: {
      projectId: "proj_serai",
      task: `${vocab.anchor} replay endpoint and mode header`,
      budget: {
        tier: "custom",
        maxItems: 2,
        maxTokens: 2500,
        budgetMode: "wire"
      }
    },
    labels: {
      mustInclude: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: endpointId,
          why: "the endpoint value is one half of the requested replay procedure"
        },
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: modeId,
          why: "the mode header value is the second half of the requested replay procedure"
        }
      ],
      mustNotInclude: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: decoyId,
          why: "overview text shares vocabulary but lacks the concrete endpoint and mode header"
        }
      ],
      graded: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: endpointId,
          grade: 3,
          why: "required endpoint value"
        },
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: modeId,
          grade: 3,
          why: "required mode header value"
        },
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: decoyId,
          grade: 0,
          why: "vocabulary-only overview without the required values"
        }
      ]
    },
    minScore: 1
  };
}

function intentRoutingStressScenario(seed: string | number): BenchScenario {
  const seedSlug = normalizeSeedSlug(seed);
  const vocab = makeNonsenseVocabulary(`intent-routing-stress:${seed}`);
  const targetId = `memory_generated_intent_routing_${seedSlug}_target`;
  const intentOnlyId = `memory_generated_intent_routing_${seedSlug}_intent_anchor`;

  return {
    schemaVersion: 1,
    scenarioId: `generated-intent-routing-stress-${seedSlug}`,
    title: `Generated intent-routing stress retrieval scenario (${seedSlug})`,
    decision: "retrieval.rank",
    provenance: {
      kind: "synthetic",
      sourceRefs: [
        "packages/bench/src/generate/templates.ts#intentRoutingStressScenario",
        `template=intent-routing-stress seed=${seedSlug}`
      ],
      adjudicatedBy: "generator-v1",
      createdAt: GENERATED_CREATED_AT
    },
    dataset: {
      base: "demo",
      nowIso: GENERATED_NOW_ISO,
      rebuildOverlayReversed: true,
      overlay: {
        memories: [
          memory({
            id: targetId,
            namespace: `synthetic.${vocab.product}`,
            subject: `current ${vocab.product} ${vocab.subsystem} routing value`,
            content: `The current ${vocab.product} ${vocab.subsystem} routing value is ${vocab.currentValue} for active production traffic.`
          }),
          memory({
            id: intentOnlyId,
            namespace: `synthetic.${vocab.product}`,
            subject: `${vocab.anchor} prior marker`,
            content: `${vocab.anchor} prior marker value was ${vocab.deprecatedValue}.`
          })
        ]
      }
    },
    request: {
      projectId: "proj_serai",
      task: `current ${vocab.product} ${vocab.subsystem} routing value`,
      sessionIntent: vocab.anchor,
      budget: {
        tier: "custom",
        maxItems: 1,
        maxTokens: 1800,
        budgetMode: "wire"
      }
    },
    labels: {
      mustInclude: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: targetId,
          why: "the current task asks for the routing value named by this memory"
        }
      ],
      mustNotInclude: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: intentOnlyId,
          why: "an exact anchor present only in session intent must not override the current task"
        }
      ],
      graded: [
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: targetId,
          grade: 3,
          why: "current task target"
        },
        {
          kind: "retrieval-item",
          sourceKind: "memories",
          ref: intentOnlyId,
          grade: 0,
          why: "intent-only prior marker"
        }
      ]
    },
    minScore: 1
  };
}

export function generateL0Scenario(options: GenerateL0Options): BenchScenario {
  switch (options.template) {
    case "anchor-long-tail":
      return anchorLongTailScenario(options.seed);
    case "conflicting-authority":
      return conflictingAuthorityScenario(options.seed);
    case "conflicting-evidence":
      return conflictingEvidenceScenario(options.seed);
    case "decoy-density":
      return decoyDensityScenario(options.seed);
    case "intent-routing-stress":
      return intentRoutingStressScenario(options.seed);
    case "multi-hop-synthesis":
      return multiHopSynthesisScenario(options.seed);
    default: {
      const exhaustive: never = options.template;
      throw new Error(`Unknown L0 generator template: ${exhaustive}`);
    }
  }
}
