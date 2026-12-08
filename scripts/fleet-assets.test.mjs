import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import test from "node:test";

import carveFleet, { meta as carveMeta } from "../fleets/templates/carve-fleet.mjs";
import fixFleet, { meta as fixMeta } from "../fleets/templates/fix-fleet.mjs";
import reviewFleet, { meta as reviewMeta } from "../fleets/templates/review-fleet.mjs";
import selfImproveNightly, { meta as selfImproveMeta } from "../fleets/self-improve/program.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// CLAUDE.md pulls the shared rules in with `@AGENTS.md`-style import lines, so the
// guidance Claude reads is CLAUDE.md plus every file it imports.
function readGuidance(path) {
  const text = readFileSync(resolve(repoRoot, path), "utf8");
  const imports = text.match(/^@\S+$/gmu) ?? [];
  return [text, ...imports.map((line) => readFileSync(resolve(repoRoot, dirname(path), line.slice(1)), "utf8"))].join("\n");
}

const durableFleetAssets = [
  "fleets/README.md",
  "fleets/templates/carve-fleet.mjs",
  "fleets/templates/fix-fleet.mjs",
  "fleets/templates/reviewer-contract.mjs",
  "fleets/templates/review-fleet.mjs",
  "fleets/self-improve/BACKLOG.md",
  "fleets/self-improve/README.md",
  "fleets/self-improve/policy.json",
  "fleets/self-improve/program.mjs",
  "fleets/self-improve/selector-prompt.md",
  "fleets/battery-v10/PLAN.md",
  "fleets/fleet-remote-v0/w0-bootstrap-runbook.md",
  "fleets/routing-v2/PLAN.md"
];

test("durable fleet runtime and contract assets survive a clean checkout", () => {
  for (const path of durableFleetAssets) {
    assert.equal(existsSync(resolve(repoRoot, path)), true, `${path} must exist`);
  }

  const tracked = spawnSync(
    "git",
    ["-C", repoRoot, "ls-files", "--error-unmatch", "--", ...durableFleetAssets],
    { encoding: "utf8" }
  );
  assert.equal(
    tracked.status,
    0,
    `durable fleet assets must be tracked, not merely present as ignored local files:\n${tracked.stderr}`
  );
});

test("campaign exhaust remains ignored without hiding the durable allowlist", () => {
  const ignored = spawnSync(
    "git",
    ["-C", repoRoot, "check-ignore", "--quiet", "fleets/local-campaign/transcript.jsonl"]
  );
  assert.equal(ignored.status, 0, "local campaign exhaust must remain ignored");

  for (const path of durableFleetAssets) {
    const result = spawnSync("git", ["-C", repoRoot, "check-ignore", "--quiet", path]);
    assert.equal(result.status, 1, `${path} must not be ignored`);
  }
});

test("binding agent gate guidance uses a unique log and zsh-safe captured exit status", () => {
  for (const path of ["AGENTS.md", "CLAUDE.md"]) {
    const content = readGuidance(path);
    assert.match(content, /zsh reserves `status`, `path`, and `argv` as read-only/, path);
    assert.match(
      content,
      /gate_log="\$\(mktemp "\$\{TMPDIR:-\/tmp\}\/serai-gate\.XXXXXX"\)"/,
      path
    );
    assert.match(content, /pnpm test > "\$gate_log" 2>&1/, path);
    assert.match(
      content,
      /gate_rc=\$\?; tail -100 "\$gate_log"; test "\$gate_rc" -eq 0/,
      path
    );
    assert.doesNotMatch(content, /\/tmp\/serai-gate\.log/, path);
  }
});

// Private descriptors are guarded by SHA-256 digests of their lowercase word n-grams, so this
// test does not publish the very strings it keeps out of the guidance. Text is lowercased,
// split into [a-z0-9] words, and every 1- to 4-word window (joined by single spaces) is hashed.
// The digest list lives in a file that is excluded from the public export: short descriptors
// can be recovered from their digests by guessing, so a public tree carries neither.
const privateGuardPath = resolve(repoRoot, "scripts/fleet-assets.private-guard.json");
const privateGuard = existsSync(privateGuardPath) ? JSON.parse(readFileSync(privateGuardPath, "utf8")) : undefined;
const FORBIDDEN_GUIDANCE_DIGESTS = new Map(privateGuard?.guidance ?? []);
const COGNITIVE_PROFILE_DIGEST = privateGuard?.cognitiveProfile;

function forbiddenDigestLabels(text, digests) {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const found = new Set();
  for (let start = 0; start < words.length; start += 1) {
    for (let size = 1; size <= 4 && start + size <= words.length; size += 1) {
      const digest = createHash("sha256").update(words.slice(start, start + size).join(" ")).digest("hex");
      const label = digests.get(digest);
      if (label) found.add(label);
    }
  }
  return [...found];
}

// AGENTS.md, CLAUDE.md and docs/system-map.html are not part of the public export; a tree
// without them has nothing to guard.
const guidanceFiles = ["AGENTS.md", "CLAUDE.md"];
const guidanceAbsent = guidanceFiles.some((path) => !existsSync(resolve(repoRoot, path)));
const systemMapPath = resolve(repoRoot, "docs/system-map.html");

test("the forbidden-descriptor digest scan matches multi-word windows across punctuation", () => {
  const canary = new Map([[createHash("sha256").update("serai digest canary").digest("hex"), "canary"]]);
  assert.deepEqual(forbiddenDigestLabels("Prose before (Serai-Digest, canary!) after.", canary), ["canary"]);
  assert.deepEqual(forbiddenDigestLabels("serai digest only", canary), []);
});

test("tracked agent guidance omits operator profile and private access details", {
  skip: guidanceAbsent ? "AGENTS.md / CLAUDE.md are not in this tree" : false
}, () => {
  const forbidden = [
    ["private key path", /~\/\.ssh\/|\/\.ssh\//i],
    ["host IPv4 address", /\b(?:\d{1,3}\.){3}\d{1,3}\b/],
    ["host IPv6 address", /\b[23][0-9a-f]{3}:(?:[0-9a-f]{0,4}:){1,6}[0-9a-f]{0,4}\b/i],
    ["private Supabase project ref", /Supabase project \(`[^`]+`\)/i]
  ];

  for (const path of guidanceFiles) {
    const content = readGuidance(path);
    for (const [label, pattern] of forbidden) {
      assert.doesNotMatch(content, pattern, `${path} must not publish ${label}`);
    }
    assert.ok(privateGuard, "scripts/fleet-assets.private-guard.json must accompany the guidance files");
    assert.deepEqual(forbiddenDigestLabels(content, FORBIDDEN_GUIDANCE_DIGESTS), [], `${path} must not publish private descriptors`);
  }
});

test("the published system map omits the operator cognitive profile", {
  skip: existsSync(systemMapPath) && privateGuard ? false : "docs/system-map.html or the private guard list is not in this tree"
}, () => {
  const content = readFileSync(systemMapPath, "utf8");
  assert.deepEqual(
    forbiddenDigestLabels(content, new Map([[COGNITIVE_PROFILE_DIGEST, "operator cognitive profile"]])),
    [],
    "docs/system-map.html must not publish the operator cognitive profile"
  );
});

test("durable fleet manifests do not depend on host-local work orders", () => {
  const tracked = spawnSync("git", ["-C", repoRoot, "ls-files", "-z", "--", "fleets/**/lanes.json"], {
    encoding: "utf8"
  });
  assert.equal(tracked.status, 0, tracked.stderr);

  for (const path of tracked.stdout.split("\0").filter(Boolean)) {
    const absolutePath = resolve(repoRoot, path);
    // A deletion under review is already absent from the candidate tree even though
    // the index still reports it until the explicit staging step.
    if (!existsSync(absolutePath)) continue;
    const content = readFileSync(absolutePath, "utf8");
    assert.doesNotMatch(
      content,
      /\/private\/tmp\/|\/Users\/[^/\s"']+\/|[A-Za-z]:\\\\Users\\\\/u,
      `${path} must reference checked-in or inline work orders`
    );
  }
});

test("root and detached-worktree probe guidance is directly executable", () => {
  const packageJson = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"));
  assert.equal(packageJson.devDependencies.tsx, "^4.19.2");

  const guidance = readFileSync(resolve(repoRoot, "AGENTS.md"), "utf8");
  assert.match(guidance, /pnpm --filter <pkg> exec vitest run test\/\.\.\./);
  assert.match(guidance, /TSX_TSCONFIG_PATH=tsconfig\.source\.json.*pnpm exec tsx src\/index\.ts fleet sync --help/);
  assert.match(guidance, /built-mode probes.*pnpm --filter @serai\/core build/i);
});

test("application Vitest configs fail closed when a package-relative probe collects no tests", () => {
  for (const path of [
    "apps/cli/vitest.config.ts",
    "apps/mcp-server/vitest.config.ts",
    "apps/web/vitest.config.ts"
  ]) {
    const content = readFileSync(resolve(repoRoot, path), "utf8");
    assert.match(content, /passWithNoTests:\s*false/, `${path} must reject zero-test probes`);
    assert.doesNotMatch(content, /passWithNoTests:\s*true/);
  }
});

const EXECUTOR_EVIDENCE = [
  "fail-before: reproduced",
  "pass-after: fixed",
  "workspace-suite: passed",
  "typecheck: passed"
];
const EXECUTOR_HEAD = "a".repeat(40);

function successfulTemplateLane(laneId, overrides = {}) {
  return {
    laneId,
    taskId: `task-${laneId}`,
    runId: `run-${laneId}`,
    laneStatus: "settled",
    runStatus: "succeeded",
    respawnCount: 0,
    summary: `${laneId} complete`,
    evidenceRefs: [...EXECUTOR_EVIDENCE],
    headSha: EXECUTOR_HEAD,
    commits: [EXECUTOR_HEAD],
    ...overrides
  };
}

async function runMutationTemplate(program, reviewerResult) {
  const integrations = [];
  const escalations = [];
  const args = program === fixFleet
    ? {
        findings: [
          {
            id: "finding-1",
            brief: "Repair one bounded finding with regression evidence.",
            claims: ["packages/core/src/example.ts"]
          }
        ]
      }
    : {
        seam: {
          brief: "Establish the bounded carve seam.",
          claims: ["packages/core/src/seam.ts"]
        },
        carves: [
          {
            id: "carve-1",
            brief: "Extract one bounded implementation slice.",
            claims: ["packages/core/src/carve.ts"]
          }
        ]
      };
  const ctx = {
    args,
    phase() {},
    async parallel(steps) {
      return await Promise.all(steps.map((step) => step()));
    },
    async lane(spec) {
      if (spec.role === "code-reviewer") {
        const executorLaneId = spec.laneId.replace(/^review-/, "");
        const executorTaskId = `task-${executorLaneId}`;
        return {
          ...reviewerResult,
          laneId: spec.laneId,
          taskId: `task-${spec.laneId}`,
          reviewedTaskIds: reviewerResult.reviewedTaskIds ?? [executorTaskId],
          reviewedHeads: reviewerResult.reviewedHeads ?? { [executorTaskId]: EXECUTOR_HEAD }
        };
      }
      return successfulTemplateLane(spec.laneId);
    },
    async integrate(options) {
      integrations.push(options);
      return { picked: [], skipped: [], joined: true };
    },
    escalate(reason) {
      escalations.push(reason);
    }
  };

  await program(ctx);
  return { integrations, escalations };
}

test("every checked-in fleet template declares its mutation posture", () => {
  assert.equal(selfImproveMeta.mutation, "integration");
  assert.equal(fixMeta.mutation, "integration");
  assert.equal(carveMeta.mutation, "integration");
  assert.equal(reviewMeta.mutation, "none");
});

test("mutation fleet templates require canonical approval and complete evidence anchoring", async (t) => {
  for (const [name, program] of [["fix-fleet", fixFleet], ["carve-fleet", carveFleet]]) {
    await t.test(name, async (templateTest) => {
      await templateTest.test("canonical rejection cannot integrate", async () => {
        const result = await runMutationTemplate(program, successfulTemplateLane("reviewer", {
          reviewDecision: "reject",
          evidenceRefs: [...EXECUTOR_EVIDENCE, "review-rerun: rejected"]
        }));
        assert.equal(result.integrations.length, 0);
        assert.match(result.escalations.join("\n"), /review failed/);
      });

      await templateTest.test("missing canonical decision cannot integrate", async () => {
        const result = await runMutationTemplate(program, successfulTemplateLane("reviewer", {
          summary: JSON.stringify({ reviewDecision: "approve" }),
          evidenceRefs: [...EXECUTOR_EVIDENCE, "review-rerun: legacy summary"]
        }));
        assert.equal(result.integrations.length, 0);
        assert.match(result.escalations.join("\n"), /review failed/);
      });

      await templateTest.test("unanchored approval cannot integrate", async () => {
        const result = await runMutationTemplate(program, successfulTemplateLane("reviewer", {
          reviewDecision: "approve",
          evidenceRefs: [EXECUTOR_EVIDENCE[0], "review-rerun: incomplete anchors"]
        }));
        assert.equal(result.integrations.length, 0);
        assert.match(result.escalations.join("\n"), /review failed/);
      });

      await templateTest.test("approval without an immutable reviewed head cannot integrate", async () => {
        const result = await runMutationTemplate(program, successfulTemplateLane("reviewer", {
          reviewDecision: "approve",
          reviewedTaskIds: [],
          reviewedHeads: {},
          evidenceRefs: [...EXECUTOR_EVIDENCE, "review-rerun: missing head"]
        }));
        assert.equal(result.integrations.length, 0);
        assert.match(result.escalations.join("\n"), /review failed/);
      });

      await templateTest.test("approval for a different immutable head cannot integrate", async () => {
        const result = await runMutationTemplate(program, successfulTemplateLane("reviewer", {
          reviewDecision: "approve",
          reviewedHeads: { "task-finding-1": "b".repeat(40) },
          evidenceRefs: [...EXECUTOR_EVIDENCE, "review-rerun: wrong head"]
        }));
        assert.equal(result.integrations.length, 0);
        assert.match(result.escalations.join("\n"), /review failed/);
      });

      // Issue #189: approve must not outrank a failed or blocked verification.
      for (const verificationStatus of ["failed", "blocked", "banana", true]) {
        await templateTest.test(`approval with verificationStatus ${JSON.stringify(verificationStatus)} cannot integrate`, async () => {
          const result = await runMutationTemplate(program, successfulTemplateLane("reviewer", {
            reviewDecision: "approve",
            verificationStatus,
            evidenceRefs: [...EXECUTOR_EVIDENCE, "review-rerun: verification not passed"]
          }));
          assert.equal(result.integrations.length, 0);
          assert.match(result.escalations.join("\n"), /review failed/);
        });
      }

      await templateTest.test("approval with verificationStatus passed can integrate", async () => {
        const result = await runMutationTemplate(program, successfulTemplateLane("reviewer", {
          reviewDecision: "approve",
          verificationStatus: " Passed ",
          evidenceRefs: [...EXECUTOR_EVIDENCE, "review-rerun: passed"]
        }));
        assert.equal(result.integrations.length, 1);
        assert.deepEqual(result.escalations, []);
      });

      await templateTest.test("canonical approval with every executor anchor can integrate", async () => {
        const result = await runMutationTemplate(program, successfulTemplateLane("reviewer", {
          reviewDecision: "approve",
          evidenceRefs: [...EXECUTOR_EVIDENCE, "review-rerun: passed"]
        }));
        assert.equal(result.integrations.length, 1);
        assert.deepEqual(result.escalations, []);
      });
    });
  }
});
