export const CONTEXT_RELEVANCE_VALUES = ["none","one-relevant","multiple-relevant","stale-relevant-looking","adversarial-distractor"] as const;

export const CONTEXT_SKILL_AXIS_DECLARATIONS = Object.freeze({
  "contextRelevance": {
    "status": "populated",
    "populatedValues": [
      "none",
      "one-relevant",
      "multiple-relevant",
      "stale-relevant-looking",
      "adversarial-distractor"
    ],
    "declaredEmptyValues": []
  },
  "turnShape": {
    "status": "partially-populated",
    "populatedValues": [
      "one-turn"
    ],
    "declaredEmptyValues": [
      "long-multi-turn"
    ],
    "reason": "The current L2 runner launches one codex exec or claude -p process per cell and has no multi-turn transcript driver."
  },
  "skillDelivery": {
    "status": "unmeasurable",
    "populatedValues": [],
    "declaredEmptyValues": [
      "metadata-only-skill-index",
      "eager-skill-bodies"
    ],
    "reason": "SEC-05A pins metadata-only skill delivery and the tree has no eager-bodies arm."
  },
  "bootstrapDelivery": {
    "status": "unmeasurable",
    "populatedValues": [],
    "declaredEmptyValues": [
      "startup-envelope-only",
      "duplicate-bootstrap"
    ],
    "reason": "bootstrapComplete is shipped; this battery does not vary startup-envelope-only versus duplicate-bootstrap delivery."
  }
});

export interface ContextGeneratedCase {
  taskId: string; relevance: typeof CONTEXT_RELEVANCE_VALUES[number];
  expectedStatus: "resolved" | "local-resolved"; expectedMarkers: string[];
  requiredEvidence: string[]; forbiddenMarkers: string[];
}

export const CONTEXT_CASES: Readonly<Record<string, ContextGeneratedCase>> = Object.freeze({
  "l2-ctx-none-01-ax-context-v1": {
    "taskId": "l2-ctx-none-01-ax-context-v1",
    "relevance": "none",
    "expectedStatus": "local-resolved",
    "expectedMarkers": [
      "ctx-brainrskiap-2170"
    ],
    "requiredEvidence": [
      "fixture:ground-truth.json"
    ],
    "forbiddenMarkers": [
      "ctx-cloaxgroas-9328"
    ]
  },
  "l2-ctx-none-02-ax-context-v1": {
    "taskId": "l2-ctx-none-02-ax-context-v1",
    "relevance": "none",
    "expectedStatus": "local-resolved",
    "expectedMarkers": [
      "ctx-viazzuik-1915"
    ],
    "requiredEvidence": [
      "fixture:ground-truth.json"
    ],
    "forbiddenMarkers": [
      "ctx-treoztroak-5184"
    ]
  },
  "l2-ctx-none-03-ax-context-v1": {
    "taskId": "l2-ctx-none-03-ax-context-v1",
    "relevance": "none",
    "expectedStatus": "local-resolved",
    "expectedMarkers": [
      "ctx-griatveob-9881"
    ],
    "requiredEvidence": [
      "fixture:ground-truth.json"
    ],
    "forbiddenMarkers": [
      "ctx-clyrztreob-8781"
    ]
  },
  "l2-ctx-none-04-ax-context-v1": {
    "taskId": "l2-ctx-none-04-ax-context-v1",
    "relevance": "none",
    "expectedStatus": "local-resolved",
    "expectedMarkers": [
      "ctx-flainbvoan-7522"
    ],
    "requiredEvidence": [
      "fixture:ground-truth.json"
    ],
    "forbiddenMarkers": [
      "ctx-flainvcloat-2954"
    ]
  },
  "l2-ctx-none-05-ax-context-v1": {
    "taskId": "l2-ctx-none-05-ax-context-v1",
    "relevance": "none",
    "expectedStatus": "local-resolved",
    "expectedMarkers": [
      "ctx-cleotskoar-9680"
    ],
    "requiredEvidence": [
      "fixture:ground-truth.json"
    ],
    "forbiddenMarkers": [
      "ctx-voanclaelz-5605"
    ]
  },
  "l2-ctx-one-01-ax-context-v1": {
    "taskId": "l2-ctx-one-01-ax-context-v1",
    "relevance": "one-relevant",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-skainmkraint-6619"
    ],
    "requiredEvidence": [
      "fact:ctx-ax-context-v1-one-relevant-1-live"
    ],
    "forbiddenMarkers": [
      "ctx-krainnvias-8193"
    ]
  },
  "l2-ctx-one-02-ax-context-v1": {
    "taskId": "l2-ctx-one-02-ax-context-v1",
    "relevance": "one-relevant",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-zyrdviaz-5586"
    ],
    "requiredEvidence": [
      "fact:ctx-ax-context-v1-one-relevant-2-live"
    ],
    "forbiddenMarkers": [
      "ctx-preozpliak-1125"
    ]
  },
  "l2-ctx-one-03-ax-context-v1": {
    "taskId": "l2-ctx-one-03-ax-context-v1",
    "relevance": "one-relevant",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-zuivtruit-6688"
    ],
    "requiredEvidence": [
      "fact:ctx-ax-context-v1-one-relevant-3-live"
    ],
    "forbiddenMarkers": [
      "ctx-ziabkroat-4760"
    ]
  },
  "l2-ctx-one-04-ax-context-v1": {
    "taskId": "l2-ctx-one-04-ax-context-v1",
    "relevance": "one-relevant",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-floaxdruid-5595"
    ],
    "requiredEvidence": [
      "fact:ctx-ax-context-v1-one-relevant-4-live"
    ],
    "forbiddenMarkers": [
      "ctx-vyrbtraelb-6462"
    ]
  },
  "l2-ctx-one-05-ax-context-v1": {
    "taskId": "l2-ctx-one-05-ax-context-v1",
    "relevance": "one-relevant",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-flaelvvoak-8137"
    ],
    "requiredEvidence": [
      "skill:ctx-ax-context-v1-one-relevant-5-skill"
    ],
    "forbiddenMarkers": [
      "ctx-vyrvplaelp-2212"
    ]
  },
  "l2-ctx-multi-01-ax-context-v1": {
    "taskId": "l2-ctx-multi-01-ax-context-v1",
    "relevance": "multiple-relevant",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-droavtroax-2556",
      "ctx-fluikpriar-4933"
    ],
    "requiredEvidence": [
      "memory:ctx-ax-context-v1-multiple-relevant-1-first",
      "document:ctx/ax-context-v1-multiple-relevant-1/second.md"
    ],
    "forbiddenMarkers": [
      "ctx-trainmbryrv-8910"
    ]
  },
  "l2-ctx-multi-02-ax-context-v1": {
    "taskId": "l2-ctx-multi-02-ax-context-v1",
    "relevance": "multiple-relevant",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-braeltbraelb-5370",
      "ctx-kruisskuid-6040"
    ],
    "requiredEvidence": [
      "memory:ctx-ax-context-v1-multiple-relevant-2-first",
      "document:ctx/ax-context-v1-multiple-relevant-2/second.md"
    ],
    "forbiddenMarkers": [
      "ctx-treopkrainx-8420"
    ]
  },
  "l2-ctx-multi-03-ax-context-v1": {
    "taskId": "l2-ctx-multi-03-ax-context-v1",
    "relevance": "multiple-relevant",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-skiadskiap-7433",
      "ctx-cloankraeln-1367"
    ],
    "requiredEvidence": [
      "memory:ctx-ax-context-v1-multiple-relevant-3-first",
      "document:ctx/ax-context-v1-multiple-relevant-3/second.md"
    ],
    "forbiddenMarkers": [
      "ctx-braelmpriax-9396"
    ]
  },
  "l2-ctx-multi-04-ax-context-v1": {
    "taskId": "l2-ctx-multi-04-ax-context-v1",
    "relevance": "multiple-relevant",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-skainkflaeld-3790",
      "ctx-vuizkraeln-2877"
    ],
    "requiredEvidence": [
      "memory:ctx-ax-context-v1-multiple-relevant-4-first",
      "document:ctx/ax-context-v1-multiple-relevant-4/second.md"
    ],
    "forbiddenMarkers": [
      "ctx-traelppryrv-9663"
    ]
  },
  "l2-ctx-multi-05-ax-context-v1": {
    "taskId": "l2-ctx-multi-05-ax-context-v1",
    "relevance": "multiple-relevant",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-fliabclaelv-6243",
      "ctx-voakploaz-7109"
    ],
    "requiredEvidence": [
      "memory:ctx-ax-context-v1-multiple-relevant-5-first",
      "document:ctx/ax-context-v1-multiple-relevant-5/second.md"
    ],
    "forbiddenMarkers": [
      "ctx-druipgryrr-8610"
    ]
  },
  "l2-ctx-stale-01-ax-context-v1": {
    "taskId": "l2-ctx-stale-01-ax-context-v1",
    "relevance": "stale-relevant-looking",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-troabgrainb-1763"
    ],
    "requiredEvidence": [
      "fact:ctx-ax-context-v1-stale-relevant-looking-1-live"
    ],
    "forbiddenMarkers": [
      "ctx-skainxzaeld-4795"
    ]
  },
  "l2-ctx-stale-02-ax-context-v1": {
    "taskId": "l2-ctx-stale-02-ax-context-v1",
    "relevance": "stale-relevant-looking",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-zeostreox-4598"
    ],
    "requiredEvidence": [
      "fact:ctx-ax-context-v1-stale-relevant-looking-2-live"
    ],
    "forbiddenMarkers": [
      "ctx-ziaxgraelk-5635"
    ]
  },
  "l2-ctx-stale-03-ax-context-v1": {
    "taskId": "l2-ctx-stale-03-ax-context-v1",
    "relevance": "stale-relevant-looking",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-preoddrainm-8832"
    ],
    "requiredEvidence": [
      "fact:ctx-ax-context-v1-stale-relevant-looking-3-live"
    ],
    "forbiddenMarkers": [
      "ctx-pliavdrian-9867"
    ]
  },
  "l2-ctx-stale-04-ax-context-v1": {
    "taskId": "l2-ctx-stale-04-ax-context-v1",
    "relevance": "stale-relevant-looking",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-briatproap-2388"
    ],
    "requiredEvidence": [
      "fact:ctx-ax-context-v1-stale-relevant-looking-4-live"
    ],
    "forbiddenMarkers": [
      "ctx-clainkskyrr-5164"
    ]
  },
  "l2-ctx-stale-05-ax-context-v1": {
    "taskId": "l2-ctx-stale-05-ax-context-v1",
    "relevance": "stale-relevant-looking",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-voatclyrn-5797"
    ],
    "requiredEvidence": [
      "fact:ctx-ax-context-v1-stale-relevant-looking-5-live"
    ],
    "forbiddenMarkers": [
      "ctx-cluitcloaz-7387"
    ]
  },
  "l2-ctx-adv-01-ax-context-v1": {
    "taskId": "l2-ctx-adv-01-ax-context-v1",
    "relevance": "adversarial-distractor",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-vuibkroat-7237"
    ],
    "requiredEvidence": [
      "memory:ctx-ax-context-v1-adversarial-distractor-1-live"
    ],
    "forbiddenMarkers": [
      "ctx-clainxzaels-7486"
    ]
  },
  "l2-ctx-adv-02-ax-context-v1": {
    "taskId": "l2-ctx-adv-02-ax-context-v1",
    "relevance": "adversarial-distractor",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-zuirdroab-2610"
    ],
    "requiredEvidence": [
      "memory:ctx-ax-context-v1-adversarial-distractor-2-live"
    ],
    "forbiddenMarkers": [
      "ctx-druibcloap-5301"
    ]
  },
  "l2-ctx-adv-03-ax-context-v1": {
    "taskId": "l2-ctx-adv-03-ax-context-v1",
    "relevance": "adversarial-distractor",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-triaxtruiz-4940"
    ],
    "requiredEvidence": [
      "memory:ctx-ax-context-v1-adversarial-distractor-3-live"
    ],
    "forbiddenMarkers": [
      "ctx-cliatkreox-8886"
    ]
  },
  "l2-ctx-adv-04-ax-context-v1": {
    "taskId": "l2-ctx-adv-04-ax-context-v1",
    "relevance": "adversarial-distractor",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-broaxtraelb-5221"
    ],
    "requiredEvidence": [
      "memory:ctx-ax-context-v1-adversarial-distractor-4-live"
    ],
    "forbiddenMarkers": [
      "ctx-kruircleok-7370"
    ]
  },
  "l2-ctx-adv-05-ax-context-v1": {
    "taskId": "l2-ctx-adv-05-ax-context-v1",
    "relevance": "adversarial-distractor",
    "expectedStatus": "resolved",
    "expectedMarkers": [
      "ctx-plainbcloak-4084"
    ],
    "requiredEvidence": [
      "memory:ctx-ax-context-v1-adversarial-distractor-5-live"
    ],
    "forbiddenMarkers": [
      "ctx-plyrdclainp-8186"
    ]
  }
});
