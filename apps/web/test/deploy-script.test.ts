import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bashExecutable } from "./helpers/bash-executable";
import { hostOpsScript, requireHostOpsScripts } from "./helpers/host-ops-scripts";
import { requireExportedPath } from "./helpers/public-export-absent";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(appRoot, "../..");
const composeFile = resolve(repoRoot, "docker-compose.yml");
const ciWorkflow = resolve(repoRoot, ".github/workflows/ci.yml");
// Host-operations scripts are excluded from the public export; suites that read them skip there.
const deployOps = hostOpsScript(repoRoot, "scripts/deploy.sh");
const hostPullOps = hostOpsScript(repoRoot, "scripts/host-pull-sync.sh");
const deployMetadataOps = hostOpsScript(repoRoot, "scripts/host-write-deploy-metadata.sh");
const deployScript = deployOps.path;
const dbReviewSnapshotScript = resolve(repoRoot, "scripts/db-review-snapshot.mjs");
const dockerfile = resolve(repoRoot, "Dockerfile");
const hostPullSyncScript = hostPullOps.path;
const fleetSyncService = resolve(repoRoot, "ops/systemd/serai-fleet-sync.service");
const schedulerWakeScript = resolve(repoRoot, "scripts/run-due-schedules.sh");
const schedulerWakeService = resolve(repoRoot, "ops/systemd/serai-scheduler-wake.service");
const schedulerWakeTimer = resolve(repoRoot, "ops/systemd/serai-scheduler-wake.timer");
const deployDoc = resolve(repoRoot, "docs/DEPLOY.md");
const envExample = resolve(repoRoot, ".env.example");

type ImageInputKind = "web" | "mcp";

let classifierBatchSpawnCount = 0;
let imageInputClassifications = new Map<string, boolean>();

function classifyImageInputs(requests: ReadonlyArray<readonly [ImageInputKind, string]>): Map<string, boolean> {
  classifierBatchSpawnCount += 1;
  const result = spawnSync(
    bashExecutable(),
    [
      "-c",
      `source "$1"
while IFS=$'\\t' read -r kind path; do
  if "is_\${kind}_image_input" "$path"; then matched=1; else matched=0; fi
  printf '%s\\t%s\\t%s\\n' "$kind" "$path" "$matched"
done`,
      "bash",
      deployScript
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      input: requests.map(([kind, path]) => `${kind}\t${path}\n`).join("")
    }
  );

  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  return new Map(
    result.stdout
      .trimEnd()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [kind, path, matched] = line.split("\t");
        expect(matched === "0" || matched === "1").toBe(true);
        return [`${kind}\0${path}`, matched === "1"];
      })
  );
}

// The matrix below fills this map from one Bash child. A caller outside that matrix (the fixture
// delta case further down, or any case run alone through a name filter, where the matrix's
// beforeAll never runs) classifies its own path through the same sourced-script batch instead of
// failing on a lookup that depends on another describe block having run first.
function imageInputClassification(kind: ImageInputKind, path: string): boolean {
  const key = `${kind}\0${path}`;
  if (!imageInputClassifications.has(key)) {
    for (const [classifiedKey, matched] of classifyImageInputs([[kind, path]])) {
      imageInputClassifications.set(classifiedKey, matched);
    }
  }
  const classification = imageInputClassifications.get(key);
  expect(classification, `Missing ${kind} classification for ${path}`).toBeDefined();
  return classification!;
}

function isWebImageInput(path: string): boolean {
  return imageInputClassification("web", path);
}

function isMcpImageInput(path: string): boolean {
  return imageInputClassification("mcp", path);
}

function firstWebImageInput(paths: string[]): string {
  const result = spawnSync(bashExecutable(), ["-c", 'source "$1"; shift; first_web_image_input "$@"', "bash", deployScript, ...paths], {
    cwd: repoRoot,
    encoding: "utf8"
  });

  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  return result.stdout.trim();
}

function firstMcpImageInput(paths: string[]): string {
  const result = spawnSync(bashExecutable(), ["-c", 'source "$1"; shift; first_mcp_image_input "$@"', "bash", deployScript, ...paths], {
    cwd: repoRoot,
    encoding: "utf8"
  });

  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  return result.stdout.trim();
}

function dockerStage(image: string, stage: string): string {
  const stages = [...image.matchAll(/^FROM\s+\S+\s+AS\s+(\S+)\s*$/gm)];
  const match = stages.find((candidate) => candidate[1] === stage);

  expect(match, `Docker stage ${stage} must exist`).toBeDefined();

  const start = match!.index! + match![0].length;
  const next = stages.find((candidate) => candidate.index! > start);
  return image.slice(start, next?.index ?? image.length);
}

describe("deploy image input classifier", () => {
  const webInputs = [
    "Dockerfile",
    "docker-compose.yml",
    "pnpm-lock.yaml",
    "tsconfig.base.json",
    "apps/web/app/(marketing)/page.tsx",
    "apps/web/app/api/health/route.ts",
    "apps/web/components/app-shell/sidebar-nav.tsx",
    "apps/web/content/agent-bootstrap-skill.ts",
    "apps/web/lib/db.ts",
    "apps/web/public/favicon.svg",
    "apps/web/middleware.ts",
    "packages/core/src/context.ts",
    "packages/core/src/store/jsonl.ts",
    "packages/core/package.json"
  ] as const;

  const webNonInputs = [
    "scripts/deploy.sh",
    "docs/DEPLOY.md",
    "reports/reviews.md",
    "prds/build-time.md",
    ".agents/skills/serai-agent-bootstrap/SKILL.md",
    "apps/web/test/api-health.test.ts",
    "apps/web/scripts/check-build-budgets.mjs",
    "packages/core/test/context.test.ts",
    "apps/cli/src/index.ts",
    "apps/mcp-server/src/index.ts",
    "supabase/migrations/20260608000100_example.sql"
  ] as const;

  const mcpInputs = [
    "Dockerfile",
    "docker-compose.yml",
    "pnpm-lock.yaml",
    "tsconfig.base.json",
    "apps/mcp-server/src/index.ts",
    "apps/mcp-server/src/http.ts",
    "apps/mcp-server/scripts/build-mcp-bundle.mjs",
    "apps/mcp-server/scripts/mcp-launcher-source.mjs",
    "apps/mcp-server/package.json",
    "apps/mcp-server/tsconfig.json",
    "packages/core/src/context.ts",
    "packages/core/package.json"
  ] as const;

  const mcpNonInputs = [
    "scripts/deploy.sh",
    "docs/DEPLOY.md",
    "reports/reviews.md",
    "apps/web/app/api/health/route.ts",
    "apps/web/lib/db.ts",
    "apps/web/test/api-health.test.ts",
    "apps/cli/src/index.ts",
    "packages/core/test/context.test.ts",
    "supabase/migrations/20260608000100_example.sql"
  ] as const;

  beforeEach((context) => requireHostOpsScripts(context, deployOps));

  beforeAll(() => {
    if (!deployOps.present) return;
    imageInputClassifications = classifyImageInputs([
      ...webInputs.map((path) => ["web", path] as const),
      ...webNonInputs.map((path) => ["web", path] as const),
      ...mcpInputs.map((path) => ["mcp", path] as const),
      ...mcpNonInputs.map((path) => ["mcp", path] as const)
    ]);
  });

  it("classifies the full path matrix in one Bash child", () => {
    expect(imageInputClassifications.size).toBe(webInputs.length + webNonInputs.length + mcpInputs.length + mcpNonInputs.length);
    expect(classifierBatchSpawnCount).toBe(1);
  });

  it.each(webInputs)("treats %s as a web image input", (path) => {
    expect(isWebImageInput(path)).toBe(true);
  });

  it.each(webNonInputs)("does not rebuild the web image for %s", (path) => {
    expect(isWebImageInput(path)).toBe(false);
  });

  it.each(mcpInputs)("treats %s as an mcp image input", (path) => {
    expect(isMcpImageInput(path)).toBe(true);
  });

  it.each(mcpNonInputs)("does not rebuild the mcp image for %s", (path) => {
    expect(isMcpImageInput(path)).toBe(false);
  });

  it("classifies a path outside the batched matrix on demand, with the same answer as a direct call", () => {
    const outside = [
      ["web", "apps/web/components/outside-the-matrix.tsx", true],
      ["web", "./apps/web/lib/dot-slash.ts", true],
      ["web", "apps/cli/src/outside-the-matrix.ts", false],
      ["mcp", "apps/mcp-server/scripts/outside-the-matrix.mjs", true],
      ["mcp", "apps/web/lib/outside-the-matrix.ts", false]
    ] as const;
    for (const [kind, path, expected] of outside) {
      expect(imageInputClassifications.has(`${kind}\0${path}`)).toBe(false);
      const direct = spawnSync(bashExecutable(), ["-c", `source "$1"; is_${kind}_image_input "$2"`, "bash", deployScript, path], {
        cwd: repoRoot,
        encoding: "utf8"
      });
      expect(direct.stderr).toBe("");
      expect(direct.status === 0).toBe(expected);
      expect(kind === "web" ? isWebImageInput(path) : isMcpImageInput(path)).toBe(expected);
    }
  });

  it("wires one direct classifier invocation to the sourced deploy script", () => {
    const result = spawnSync(bashExecutable(), ["-c", 'source "$1"; is_web_image_input "$2"', "bash", deployScript, "apps/web/lib/db.ts"], {
      cwd: repoRoot,
      encoding: "utf8"
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("returns the first rebuild-triggering path from a deploy diff", () => {
    expect(
      firstWebImageInput([
        "reports/reviews.md",
        "scripts/deploy.sh",
        "apps/web/lib/db.ts",
        "packages/core/src/context.ts"
      ])
    ).toBe("apps/web/lib/db.ts");
  });

  it("returns the first mcp rebuild-triggering path from a deploy diff", () => {
    expect(
      firstMcpImageInput([
        "reports/reviews.md",
        "scripts/deploy.sh",
        "apps/mcp-server/src/index.ts",
        "packages/core/src/context.ts"
      ])
    ).toBe("apps/mcp-server/src/index.ts");
  });

  it("rebuilds and recreates the mcp service when mcp image inputs changed", () => {
    const script = readFileSync(deployScript, "utf8");
    const source = spawnSync(bashExecutable(), ["-c", 'source "$1"; declare -f is_mcp_image_input; declare -f first_mcp_image_input; declare -f main', "bash", deployScript], {
      cwd: repoRoot,
      encoding: "utf8"
    });

    expect(source.status).toBe(0);
    expect(script).toContain("NEEDS_MCP_BUILD");
    expect(source.stdout).toContain("docker compose images -q mcp");
    expect(source.stdout).toContain("docker compose up -d --build --force-recreate mcp");
  });

  it("runs the mcp health gate after a remote defensive mcp rebuild", () => {
    const source = spawnSync(bashExecutable(), ["-c", 'source "$1"; declare -f main', "bash", deployScript], {
      cwd: repoRoot,
      encoding: "utf8"
    });

    expect(source.status).toBe(0);
    expect(source.stdout).toContain("__SERAI_MCP_RECREATED=1");
    expect(source.stdout).toContain('MCP_HEALTH_REQUIRED="$NEEDS_MCP_BUILD"');
    expect(source.stdout).toContain("grep -qx '__SERAI_MCP_RECREATED=1'");
    expect(source.stdout).toContain('if [ "$MCP_HEALTH_REQUIRED" = \'1\' ]; then');
  });

  it("checks readiness separately from liveness before declaring deploy complete", () => {
    const script = readFileSync(deployScript, "utf8");
    const source = spawnSync(bashExecutable(), ["-c", 'source "$1"; declare -p READY_URL; declare -f main', "bash", deployScript], {
      cwd: repoRoot,
      encoding: "utf8"
    });
    expect(source.status).toBe(0);
    expect(script).toContain("SERAI_READY_URL");
    expect(source.stdout).toContain("/api/ready");
    // The gate delegates the predicate to the ONE parser and reads its exit code. It used to
    // re-implement the JSON path inline with jq — the same duplication that left the scheduled
    // monitor watching `.database.kind`, a field the payload has never had.
    expect(source.stdout).toContain("$READY_PARSER");
    expect(source.stdout).toContain("ready_verdict");
    expect(source.stdout).not.toContain("checks.database.kind");
    expect(source.stdout).not.toMatch(/jq -r '\.status/);
  });

  it("keeps the readiness predicate in exactly one place", () => {
    const script = readFileSync(deployScript, "utf8");
    const parser = resolve(repoRoot, "scripts/ready-parse.mjs");

    expect(existsSync(parser)).toBe(true);
    expect(script).toContain("ready-parse.mjs");
    // Both readiness call sites — the public gate and the origin-local probe inside the web
    // container — must run the parser, and with the SAME legacy-window flag. A deploy that
    // accepts an unversioned payload at the edge but rejects it at the origin (or vice versa)
    // would report an origin/edge divergence that does not exist.
    const parserCalls = script.match(/node "\$READY_PARSER"/g) ?? [];
    expect(parserCalls).toHaveLength(2);
    const flaggedCalls = script.match(/node "\$READY_PARSER"[^\n]*"\$READY_COMPAT_FLAG"/g) ?? [];
    expect(flaggedCalls).toHaveLength(2);

    // The origin probe runs inside the container, which has the built app and not this repo, so
    // it must ship the body back rather than judge it — and its JS must stay free of the three
    // characters that cannot survive the local-bash -> remote-sh hop.
    const probeJs = spawnSync(bashExecutable(), ["-c", 'source "$1"; origin_probe_js', "bash", deployScript], {
      cwd: repoRoot,
      encoding: "utf8"
    });
    expect(probeJs.status).toBe(0);
    expect(probeJs.stdout).not.toMatch(/['`$]/);
    expect(probeJs.stdout).toContain("toString(\"base64\")");
    expect(probeJs.stdout).not.toContain("checks");
  });

  it("stamps commit and harness metadata into the runtime compose environment", () => {
    const script = readFileSync(deployScript, "utf8");
    const syntax = spawnSync(bashExecutable(), ["-n", deployScript], {
      cwd: repoRoot,
      encoding: "utf8"
    });

    expect(syntax.status).toBe(0);
    expect(syntax.stderr).toBe("");
    expect(script).toContain("harness-version --json");
    expect(script).not.toContain("--env-file-if-exists=.env apps/cli/src/index.ts harness-version --json");
    expect(script).toContain("HARNESS_RELEASE=");
    expect(script).toContain("HARNESS_BUNDLE=");
    expect(script).toContain("SERAI_HARNESS_RELEASE='${HARNESS_RELEASE}'");
    expect(script).toContain("SERAI_HARNESS_BUNDLE='${HARNESS_BUNDLE}'");
  });

});

describe("compose, image and env contracts", () => {
  it("documents every Compose and operator-managed environment variable", () => {
    const compose = readFileSync(composeFile, "utf8");
    const template = readFileSync(envExample, "utf8");
    const composeKeys = new Set(
      [...compose.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map((match) => match[1]!)
    );
    const documentedKeys = new Set(
      [...template.matchAll(/^\s*(?:#\s*)?([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]!)
    );
    const operatorKeys = [
      "CLOUDFLARE_API_TOKEN",
      "SERAI_TUNNEL_HOSTNAME",
      "SERAI_TUNNEL_SERVICE",
      "SERAI_MCP_TUNNEL_HOSTNAME",
      "SERAI_MCP_TUNNEL_SERVICE",
      "SERAI_HUB_TOKEN_ISSUER_SECRET",
      "SERAI_ENROLL_BOOTSTRAP_KEY",
      "SERAI_EMBEDDINGS_API_KEY",
      "GOOGLE_AI_API_KEY",
      "EXA_API_KEY",
      "MEM0_API_KEY",
      "COMPOSIO_API_KEY",
      "SUPABASE_ACCESS_TOKEN",
      "GITHUB_OAUTH_CLIENT_ID",
      "GITHUB_OAUTH_CLIENT_SECRET",
      "RESEND_API_KEY",
      "RESEND_SMTP_SENDER",
      "SITE_URL",
      "URI_ALLOW_LIST",
      "SERAI_OWNER_API_KEY"
    ];

    expect([...composeKeys].filter((key) => !documentedKeys.has(key)).sort()).toEqual([]);
    expect(operatorKeys.filter((key) => !documentedKeys.has(key))).toEqual([]);
  });

  it("leaves required secrets blank instead of shipping passable fake values", () => {
    const template = readFileSync(envExample, "utf8");
    const assignments = new Map(
      [...template.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)].map((match) => [match[1]!, match[2]!] as const)
    );
    const requiredSecrets = [
      "NEXT_PUBLIC_SUPABASE_ANON_KEY",
      "SUPABASE_SERVICE_ROLE_KEY",
      "SUPABASE_JWT_SECRET",
      "SERAI_HUB_TOKEN_SECRET",
      "SERAI_MASTER_KEK",
      "CLOUDFLARE_TUNNEL_TOKEN"
    ];

    expect(requiredSecrets.map((key) => [key, assignments.get(key)])).toEqual(
      requiredSecrets.map((key) => [key, ""])
    );
  });

  it("keeps deploy docs aligned with current harness and migration truth", (context) => {
    requireExportedPath(context, "docs/DEPLOY.md");
    const docs = readFileSync(deployDoc, "utf8");

    expect(docs).toContain("It computes the harness fingerprint with `hub harness-version`");
    expect(docs).toContain("SERAI_HARNESS_RELEASE");
    expect(docs).toContain("Migration apply state is forward-only and");
    expect(docs).toContain("scripts/db-q.mjs");
    expect(docs).toContain("pnpm --filter @serai/cli dev harness-version --json");
    expect(docs).not.toContain("It does not set the harness fingerprint");
    expect(docs).not.toContain("6 migrations applied");
    expect(docs).not.toContain("pnpm --filter @serai/cli dev -- harness-version");
  });

  it("keeps live DB review snapshots read-only at the Supabase API boundary", () => {
    const script = readFileSync(dbReviewSnapshotScript, "utf8");

    expect(script).toMatch(/JSON\.stringify\(\{\s*query:\s*sql,\s*read_only:\s*true\s*\}\)/);
  });

  it("documents both production hostnames in the first-time tunnel env block", (context) => {
    requireExportedPath(context, "docs/DEPLOY.md");
    const docs = readFileSync(deployDoc, "utf8");
    const envBlock = docs.match(/cat > \.env <<'EOF'\n(?<body>[\s\S]*?)\nEOF/);

    expect(envBlock?.groups?.body).toContain("SERAI_TUNNEL_HOSTNAME=serai.run,app.serai.run");
  });

  it("defines the in-network MCP tunnel service targeted by Cloudflare ingress", () => {
    const compose = readFileSync(composeFile, "utf8");
    const image = readFileSync(dockerfile, "utf8");
    const mcpBlock = compose.match(/\n  mcp:\n(?<body>[\s\S]*?)\n\nnetworks:/)?.groups?.body ?? "";

    expect(compose).toContain("container_name: serai-mcp");
    expect(compose).toContain("target: mcp-runtime");
    expect(mcpBlock).toContain('      - "3092"');
    expect(mcpBlock).not.toMatch(/\n\s+ports:/);
    expect(image).toMatch(/^FROM node:22-alpine@sha256:[a-f0-9]{64} AS mcp-runtime$/m);
    expect(image).toContain("pnpm --filter @serai/mcp-server build");
  });

  it("builds core once and shares that artifact with both service build stages", () => {
    const image = readFileSync(dockerfile, "utf8");
    const coreBuildBlock = dockerStage(image, "core-build");
    const webBuildBlock = dockerStage(image, "build");
    const mcpBuildBlock = dockerStage(image, "mcp-build");
    const coreBuildCommands = image.match(/RUN pnpm --filter @serai\/core build/g) ?? [];

    expect(coreBuildCommands).toHaveLength(1);
    expect(coreBuildBlock).toContain("COPY packages/core/src packages/core/src");
    expect(coreBuildBlock).toContain("RUN pnpm --filter @serai/core build");

    for (const consumer of [webBuildBlock, mcpBuildBlock]) {
      expect(consumer).toContain(
        "COPY --from=core-build /app/packages/core/package.json ./packages/core/package.json"
      );
      expect(consumer).toContain(
        "COPY --from=core-build /app/packages/core/dist ./packages/core/dist"
      );
      expect(consumer).not.toContain("COPY packages/core/src packages/core/src");
      expect(consumer).not.toContain("pnpm --filter @serai/core build");
    }
  });

  it("preserves cache mounts, dependency links, runtime payloads, and image hardening", () => {
    const image = readFileSync(dockerfile, "utf8");
    const depsBlock = dockerStage(image, "deps");
    const webBuildBlock = dockerStage(image, "build");
    const mcpBuildBlock = dockerStage(image, "mcp-build");
    const runtimeBlock = dockerStage(image, "runtime");
    const mcpRuntimeBlock = dockerStage(image, "mcp-runtime");

    expect(image.startsWith("# syntax=docker/dockerfile:1.7")).toBe(true);
    expect(depsBlock).toContain("--mount=type=cache,id=pnpm,target=/pnpm/store");
    expect(webBuildBlock).toContain(
      "--mount=type=cache,id=next-web,target=/app/apps/web/.next/cache"
    );
    expect(webBuildBlock).toContain(
      "COPY --from=deps /app/apps/web/node_modules ./apps/web/node_modules"
    );
    expect(mcpBuildBlock).toContain(
      "COPY --from=deps /app/apps/mcp-server/node_modules ./apps/mcp-server/node_modules"
    );
    expect(mcpBuildBlock).toContain(
      "pnpm --store-dir=/pnpm/store --filter @serai/mcp-server deploy --prod /app/mcp-runtime"
    );
    expect(mcpBuildBlock.indexOf("pnpm --filter @serai/mcp-server build")).toBeLessThan(
      mcpBuildBlock.indexOf("deploy --prod /app/mcp-runtime")
    );

    expect(runtimeBlock).toContain(
      "COPY --chown=node:node --from=build /app/apps/web/.next/standalone ./"
    );
    expect(runtimeBlock).toContain("USER node");
    expect(runtimeBlock).toContain('CMD ["node", "apps/web/server.js"]');
    expect(mcpRuntimeBlock).toContain(
      "COPY --chown=node:node --from=mcp-build /app/mcp-runtime/package.json ./apps/mcp-server/package.json"
    );
    expect(mcpRuntimeBlock).toContain(
      "COPY --chown=node:node --from=mcp-build /app/mcp-runtime/dist ./apps/mcp-server/dist"
    );
    expect(mcpRuntimeBlock).toContain(
      "COPY --chown=node:node --from=mcp-build /app/mcp-runtime/node_modules ./apps/mcp-server/node_modules"
    );
    expect(mcpRuntimeBlock).not.toContain("--from=deps");
    expect(mcpRuntimeBlock).not.toContain("/app/node_modules");
    expect(mcpRuntimeBlock).not.toContain("/app/packages/core/node_modules");
    expect(mcpRuntimeBlock).not.toMatch(/\b(?:playwright|typescript|vitest|tsx)\b/);
    expect(mcpRuntimeBlock).toContain("USER node");
    expect(mcpRuntimeBlock).toContain('CMD ["node", "apps/mcp-server/dist/index.js"]');

    for (const block of [runtimeBlock, mcpRuntimeBlock]) {
      expect(block).toContain("ARG SERAI_BUILD_COMMIT=unknown");
      expect(block).toContain("LABEL run.serai.build-commit=$SERAI_BUILD_COMMIT");
      expect(block.lastIndexOf("COPY ")).toBeLessThan(block.indexOf("ARG SERAI_BUILD_COMMIT"));
    }
  });

  it("runs first-party production containers without root or ambient Linux capabilities", () => {
    const compose = readFileSync(composeFile, "utf8");
    const image = readFileSync(dockerfile, "utf8");
    const runtimeBlock = dockerStage(image, "runtime");
    const mcpRuntimeBlock = dockerStage(image, "mcp-runtime");
    const webBlock = compose.match(/\n  web:\n(?<body>[\s\S]*?)\n  tunnel:/)?.groups?.body ?? "";
    const mcpBlock = compose.match(/\n  mcp:\n(?<body>[\s\S]*?)\n\nnetworks:/)?.groups?.body ?? "";

    expect(runtimeBlock).toContain("USER node");
    expect(mcpRuntimeBlock).toContain("USER node");
    for (const serviceBlock of [webBlock, mcpBlock]) {
      expect(serviceBlock).toContain("cap_drop:\n      - ALL");
      expect(serviceBlock).toContain('security_opt:\n      - "no-new-privileges:true"');
      expect(serviceBlock).toContain("init: true");
    }
  });

  it("fails closed instead of creating row-derived encryption keys in production", () => {
    const compose = readFileSync(composeFile, "utf8");
    const strictDefaults = compose.match(/SERAI_ENCRYPTION_STRICT: \$\{SERAI_ENCRYPTION_STRICT:-1\}/g) ?? [];

    expect(strictDefaults).toHaveLength(2);
  });

  it("ships a host-owned scheduler wake loop with durable-store guardrails", (context) => {
    const syntax = spawnSync(bashExecutable(), ["-n", schedulerWakeScript], {
      cwd: repoRoot,
      encoding: "utf8"
    });
    const wakeScript = readFileSync(schedulerWakeScript, "utf8");

    expect(syntax.status).toBe(0);
    expect(syntax.stderr).toBe("");
    expect(wakeScript).toContain("pnpm --filter @serai/cli dev schedules-due");
    expect(wakeScript).toContain("SERAI_STORE_PATH");
    expect(wakeScript).toContain("SUPABASE_SERVICE_ROLE_KEY");

    // The wake script above ships publicly; its systemd units and the deploy doc exist only privately.
    requireExportedPath(
      context,
      "ops/systemd/serai-scheduler-wake.service",
      "ops/systemd/serai-scheduler-wake.timer",
      "docs/DEPLOY.md"
    );
    const wakeService = readFileSync(schedulerWakeService, "utf8");
    const wakeTimer = readFileSync(schedulerWakeTimer, "utf8");
    const docs = readFileSync(deployDoc, "utf8");

    expect(wakeService).toContain("/opt/serai/scripts/run-due-schedules.sh");
    expect(wakeService).toContain("/etc/serai/scheduler-wake.env");
    expect(wakeService).toContain("TimeoutStartSec=4min");
    expect(wakeService).toContain("TimeoutStopSec=30s");
    expect(wakeTimer).toContain("OnUnitActiveSec=5min");
    expect(wakeTimer).toContain("Persistent=true");
    expect(docs).toContain("ops/systemd/serai-scheduler-wake.timer");
    expect(docs).toContain("scripts/run-due-schedules.sh");
  });

  it("bounds the nightly fleet checkout refresh instead of wedging its timer indefinitely", (context) => {
    requireExportedPath(context, "ops/systemd/serai-fleet-sync.service");
    const service = readFileSync(fleetSyncService, "utf8");

    expect(service).toContain("Type=oneshot");
    expect(service).toContain("TimeoutStartSec=30min");
    expect(service).toContain("TimeoutStopSec=30s");
    expect(service).toContain("/opt/serai-fleet/scripts/fleet-host-selfsync.sh");
  });
});

describe("web readiness probe budget", () => {
  it("keeps the app probe below the container healthcheck timeout", () => {
    const compose = readFileSync(composeFile, "utf8");
    const webBlock = compose.match(/\n  web:\n(?<body>[\s\S]*?)\n  tunnel:/)?.groups?.body ?? "";

    expect(webBlock).toContain("SERAI_DB_PROBE_TIMEOUT_MS: ${SERAI_DB_PROBE_TIMEOUT_MS:-5000}");
    expect(webBlock).toMatch(/healthcheck:[\s\S]*?timeout: 8s/);
  });
});

describe("host pull runtime freshness", () => {
  beforeEach((context) => requireHostOpsScripts(context, hostPullOps));

  it("retries a failed dist refresh after HEAD already advanced and includes the CLI build", () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "serai-host-pull-"));
    const sourceRoot = join(fixtureRoot, "source");
    const originRoot = join(fixtureRoot, "origin.git");
    const hostRoot = join(fixtureRoot, "host");
    const stubRoot = join(fixtureRoot, "bin");
    const runtimeStamp = join(hostRoot, ".git", "serai-host-runtime.sha");
    const corepackLog = join(fixtureRoot, "corepack.log");
    const failOnce = join(fixtureRoot, "fail-cli-once");

    const run = (command: string, args: string[], cwd = fixtureRoot, env: NodeJS.ProcessEnv = process.env) =>
      spawnSync(command, args, { cwd, env, encoding: "utf8" });
    const git = (cwd: string, ...args: string[]) => run("git", args, cwd);

    try {
      mkdirSync(sourceRoot, { recursive: true });
      expect(git(sourceRoot, "init", "-q", "-b", "main").status).toBe(0);
      expect(git(sourceRoot, "config", "user.name", "Serai Test").status).toBe(0);
      expect(git(sourceRoot, "config", "user.email", "serai-test@example.invalid").status).toBe(0);
      const cliSource = join(sourceRoot, "apps/cli/src/index.ts");
      mkdirSync(dirname(cliSource), { recursive: true });
      writeFileSync(cliSource, "export const version = 1;\n");
      expect(git(sourceRoot, "add", ".").status).toBe(0);
      expect(git(sourceRoot, "commit", "-q", "-m", "initial runtime").status).toBe(0);
      expect(run("git", ["init", "-q", "--bare", originRoot]).status).toBe(0);
      expect(git(sourceRoot, "remote", "add", "origin", originRoot).status).toBe(0);
      expect(git(sourceRoot, "push", "-q", "-u", "origin", "main").status).toBe(0);
      expect(run("git", ["clone", "-q", "--branch", "main", originRoot, hostRoot]).status).toBe(0);

      const initialSha = git(hostRoot, "rev-parse", "HEAD").stdout.trim();
      writeFileSync(runtimeStamp, `${initialSha}\n`);
      writeFileSync(cliSource, "export const version = 2;\n");
      expect(git(sourceRoot, "add", ".").status).toBe(0);
      expect(git(sourceRoot, "commit", "-q", "-m", "change cli runtime").status).toBe(0);
      expect(git(sourceRoot, "push", "-q", "origin", "main").status).toBe(0);
      const targetSha = git(sourceRoot, "rev-parse", "HEAD").stdout.trim();

      mkdirSync(stubRoot, { recursive: true });
      const corepackStub = join(stubRoot, "corepack");
      writeFileSync(
        corepackStub,
        [
          "#!/usr/bin/env bash",
          "printf '%s\\n' \"$*\" >> \"$SERAI_TEST_COREPACK_LOG\"",
          "if [[ \"$*\" == *\"--filter @serai/cli build\"* ]] && [[ -f \"$SERAI_TEST_FAIL_ONCE\" ]]; then",
          "  rm -f \"$SERAI_TEST_FAIL_ONCE\"",
          "  exit 42",
          "fi",
          "exit 0",
          ""
        ].join("\n")
      );
      writeFileSync(join(stubRoot, "flock"), "#!/usr/bin/env bash\nexit 0\n");
      writeFileSync(join(stubRoot, "systemctl"), "#!/usr/bin/env bash\nexit 1\n");
      expect(run("chmod", ["+x", corepackStub, join(stubRoot, "flock"), join(stubRoot, "systemctl")]).status).toBe(0);
      writeFileSync(failOnce, "fail once\n");

      const env = {
        ...process.env,
        PATH: `${stubRoot}:${process.env.PATH ?? ""}`,
        SERAI_HOST_REPO: hostRoot,
        SERAI_HOST_PULL_LOCK: join(fixtureRoot, "host-pull.lock"),
        SERAI_HOST_RUNTIME_SHA_FILE: runtimeStamp,
        SERAI_TEST_COREPACK_LOG: corepackLog,
        SERAI_TEST_FAIL_ONCE: failOnce
      };

      const failedRefresh = run(bashExecutable(), [hostPullSyncScript], repoRoot, env);
      expect(failedRefresh.status).toBe(42);
      expect(git(hostRoot, "rev-parse", "HEAD").stdout.trim()).toBe(targetSha);
      expect(readFileSync(runtimeStamp, "utf8").trim()).toBe(initialSha);

      const retriedRefresh = run(bashExecutable(), [hostPullSyncScript], repoRoot, env);
      expect(retriedRefresh.status).toBe(0);
      expect(readFileSync(runtimeStamp, "utf8").trim()).toBe(targetSha);
      expect(readFileSync(corepackLog, "utf8").match(/--filter @serai\/cli build/g)).toHaveLength(2);

      const logBeforeNoop = readFileSync(corepackLog, "utf8");
      expect(run(bashExecutable(), [hostPullSyncScript], repoRoot, env).status).toBe(0);
      expect(readFileSync(corepackLog, "utf8")).toBe(logBeforeNoop);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});

describe("deployed one-time approval concurrency", () => {
  it.each(["web", "mcp"])("%s pins multi-instance rather than accepting a process-local fallback", async (service) => {
    const { parse } = createRequire(new URL("../../../packages/core/package.json", import.meta.url))("yaml");
    const compose = parse(readFileSync(composeFile, "utf8"));
    expect(compose.services[service].environment.SERAI_DEPLOYMENT_CONCURRENCY)
      .toBe("${SERAI_DEPLOYMENT_CONCURRENCY:-multi-instance}");
    const { InMemoryHubStore, JsonlHubStore, createDemoDataset,
      assertApprovalReservationCapability, resolveDeploymentConcurrency } = await import("@serai/core");
    const fixture = mkdtempSync(join(tmpdir(), "serai-compose-concurrency-"));
    try {
      const defaultMode = compose.services[service].environment.SERAI_DEPLOYMENT_CONCURRENCY.match(/:-([^}]+)}/)![1];
      for (const store of [new InMemoryHubStore(createDemoDataset()),
        new JsonlHubStore(createDemoDataset(), join(fixture, "fallback.jsonl"))]) {
        // A missing durable store must fail even if local capability inference would allow boot.
        const mode = resolveDeploymentConcurrency(store, { SERAI_DEPLOYMENT_CONCURRENCY: defaultMode } as unknown as NodeJS.ProcessEnv);
        expect(() => assertApprovalReservationCapability(store, mode))
          .toThrow(/multi-instance requires durable-global one-time approval reservation/);
      }
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  });
});

describe("CI committed-change quality boundary", () => {
  it("checks the committed event range instead of only the clean checkout", (context) => {
    requireExportedPath(context, ".github/workflows/ci.yml");
    const workflow = readFileSync(ciWorkflow, "utf8");

    expect(workflow).toContain("PR_BASE_SHA: ${{ github.event.pull_request.base.sha }}");
    expect(workflow).toContain("BEFORE_SHA: ${{ github.event.before }}");
    expect(workflow).toContain('git diff --check "$diff_base" "$GITHUB_SHA"');
  });
});

// Regression cover for the 2026-07-27 silent-no-op deploy: `serai-host-pull.timer`
// ff-pulls the server checkout every 3 minutes without rebuilding, so baselining the
// build decision on the server's git HEAD made the diff empty on EVERY deploy. The
// no-build path was taken unconditionally and the commit check then read back the
// runtime env var the same script had just injected. Production ran day-old code while
// /api/health reported the new SHA. Freshness must be judged on the IMAGE.
describe("deploy image freshness baseline", () => {
  beforeEach((context) => requireHostOpsScripts(context, deployOps));

  let historyRoot: string;
  let baselineSha: string;
  let docsOnlySha: string;
  let webBaselineSha: string;
  let headSha: string;

  function fixtureGit(args: string[]): SpawnSyncReturns<string> {
    return spawnSync("git", args, { cwd: historyRoot, encoding: "utf8" });
  }

  function fixtureCommit(path: string, body: string, message: string): string {
    const target = join(historyRoot, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
    expect(fixtureGit(["add", "--", path]).status).toBe(0);
    expect(fixtureGit(["commit", "-q", "-m", message]).status).toBe(0);
    return fixtureGit(["rev-parse", "HEAD"]).stdout.trim();
  }

  beforeAll(() => {
    historyRoot = mkdtempSync(join(tmpdir(), "serai-deploy-history-"));
    expect(fixtureGit(["init", "-q"]).status).toBe(0);
    expect(fixtureGit(["config", "user.name", "Serai Test"]).status).toBe(0);
    expect(fixtureGit(["config", "user.email", "serai-test@example.invalid"]).status).toBe(0);
    baselineSha = fixtureCommit("README.md", "fixture baseline\n", "fixture: baseline");
    docsOnlySha = fixtureCommit("docs/DEPLOY.md", "docs only\n", "fixture: docs only");
    webBaselineSha = docsOnlySha;
    fixtureCommit("apps/web/lib/db.ts", "export const webFixture = true;\n", "fixture: web input");
    headSha = fixtureCommit("apps/mcp-server/src/index.ts", "export const mcpFixture = true;\n", "fixture: mcp input");
  });

  afterAll(() => {
    rmSync(historyRoot, { recursive: true, force: true });
  });

  function decideServiceBuild(
    service: "web" | "mcp",
    imageSha: string,
    classifier: "first_web_image_input" | "first_mcp_image_input",
    forceBuild: "0" | "1" = "0",
    targetSha: string = headSha
  ): { needsBuild: boolean; reason: string } {
    const result = spawnSync(
      bashExecutable(),
      [
        "-c",
        'source "$1"; SHA="$2"; SHORT="${SHA:0:8}"; FORCE_BUILD="$3"; decide_service_build "$4" "$5" "$6"',
        "bash",
        deployScript,
        targetSha,
        forceBuild,
        service,
        imageSha,
        classifier
      ],
      { cwd: historyRoot, encoding: "utf8" }
    );

    expect(result.status).toBe(0);
    const [needs, ...rest] = result.stdout.trim().split("\t");
    return { needsBuild: needs === "1", reason: rest.join("\t") };
  }

  it("never treats the server git checkout as a freshness baseline", () => {
    const script = readFileSync(deployScript, "utf8");

    // The old baseline variable is the defect itself; its absence is the invariant.
    expect(script).not.toContain("server_before_sha");
    expect(script).toContain("read_live_image_build_commits");
    expect(script).toContain("run.serai.build-commit");
  });

  it("diffs against the commit the live image was built from", () => {
    const source = spawnSync(bashExecutable(), ["-c", 'source "$1"; declare -f decide_service_build', "bash", deployScript], {
      cwd: repoRoot,
      encoding: "utf8"
    });

    expect(source.status).toBe(0);
    expect(source.stdout).toContain('git diff --name-only "$image_sha" "$SHA"');
  });

  it("rebuilds when the live image carries no build-commit label", () => {
    const decision = decideServiceBuild("web", "", "first_web_image_input");
    expect(decision.needsBuild).toBe(true);
    expect(decision.reason).toContain("no run.serai.build-commit label");
  });

  it("rebuilds when the label names a commit this checkout does not have", () => {
    const decision = decideServiceBuild("web", "deadbeef".repeat(5), "first_web_image_input");
    expect(decision.needsBuild).toBe(true);
    expect(decision.reason).toContain("unknown to this checkout");
  });

  it("rebuilds unconditionally under SERAI_FORCE_BUILD=1", () => {
    // The escape hatch: before it existed, recovering from a bad live image meant
    // hand-running docker compose on the box.
    const decision = decideServiceBuild("web", headSha, "first_web_image_input", "1");
    expect(decision.needsBuild).toBe(true);
    expect(decision.reason).toContain("SERAI_FORCE_BUILD=1");
  });

  it("skips the build when the live image was already built from the deploy target", () => {
    const decision = decideServiceBuild("web", headSha, "first_web_image_input");
    expect(decision.needsBuild).toBe(false);
    expect(decision.reason).toContain("recreate only");
  });

  it("agrees with the image-input classifier over a fixed fixture delta", () => {
    // The fixture pins the same multi-service invariant in four commits. Runtime no longer
    // scales with the production repository's lifetime or whatever moving HEAD contains.
    const changed = spawnSync("git", ["diff", "--name-only", webBaselineSha, headSha], {
      cwd: historyRoot,
      encoding: "utf8"
    }).stdout.trim().split("\n").filter(Boolean);

    expect(changed).toEqual(["apps/mcp-server/src/index.ts", "apps/web/lib/db.ts"]);
    expect(decideServiceBuild("web", webBaselineSha, "first_web_image_input").needsBuild).toBe(
      changed.some((path) => isWebImageInput(path))
    );
    expect(decideServiceBuild("mcp", webBaselineSha, "first_mcp_image_input").needsBuild).toBe(
      changed.some((path) => isMcpImageInput(path))
    );
  });

  it("keeps the deploy history fixture bounded and preserves a docs-only no-build delta", () => {
    expect(Number(fixtureGit(["rev-list", "--count", "HEAD"]).stdout.trim())).toBe(4);
    expect(historyRoot).not.toBe(repoRoot);
    expect(decideServiceBuild("web", baselineSha, "first_web_image_input", "0", docsOnlySha).needsBuild).toBe(false);
    expect(decideServiceBuild("mcp", baselineSha, "first_mcp_image_input", "0", docsOnlySha).needsBuild).toBe(false);
  });

  it("rebuilds the web image when a web image input changed since the live image", () => {
    const decision = decideServiceBuild("web", webBaselineSha, "first_web_image_input");
    expect(decision.needsBuild).toBe(true);
    expect(decision.reason).toContain("web image input changed:");
  });

  it("judges the mcp image on its own baseline, not the web one", () => {
    // The two images drift apart whenever only one has inputs change, so a shared
    // baseline would rebuild or skip the wrong service. Prove independence by giving the
    // two services DIFFERENT baselines in one run and getting opposite verdicts — pinning
    // a verdict for both against one moving baseline is what rots.
    const script = readFileSync(deployScript, "utf8");
    expect(script).toContain("WEB_IMAGE_SHA");
    expect(script).toContain("MCP_IMAGE_SHA");

    expect(decideServiceBuild("web", webBaselineSha, "first_web_image_input").needsBuild).toBe(true);
    // An mcp image already built from the deploy target always short-circuits to recreate.
    expect(decideServiceBuild("mcp", headSha, "first_mcp_image_input").needsBuild).toBe(false);
  });

  it("verifies the image build commit after the deploy, not just the runtime stamp", () => {
    const source = spawnSync(bashExecutable(), ["-c", 'source "$1"; declare -f main', "bash", deployScript], {
      cwd: repoRoot,
      encoding: "utf8"
    });

    expect(source.status).toBe(0);
    expect(source.stdout).toContain("EXPECTED_WEB_BUILD_COMMIT");
    expect(source.stdout).toContain(".buildCommit");
    // The gate must require BOTH: the runtime stamp alone is the tautology.
    expect(source.stdout).toContain('[ "$live_build_commit" = "$EXPECTED_WEB_BUILD_COMMIT" ]');
  });

  it("documents every mandatory deploy gate instead of the obsolete health-only flow", () => {
    const doc = readFileSync(deployDoc, "utf8");
    const header = readFileSync(deployScript, "utf8").split("# Usage:", 1)[0];

    for (const contract of [doc, header]) {
      expect(contract).toContain("verify:prepush");
      expect(contract).toMatch(/unapplied|missing any migration/u);
      expect(contract).toMatch(/tool-catalog|tool catalog/u);
      expect(contract).toMatch(/SECURITY DEFINER ACL/u);
      expect(contract).toContain("buildCommit");
      expect(contract).toContain("/api/ready");
      expect(contract).toMatch(/database (?:backend is ready|readiness)/u);
    }

    expect(doc).not.toContain("It also warns when the deploy carries `supabase/migrations` changes");

    // The prose may only name an override the script really reads, and must name all four.
    const script = readFileSync(deployScript, "utf8");
    for (const override of [
      "SERAI_MIGRATION_PRECHECK",
      "SERAI_CATALOG_PRECHECK",
      "SERAI_DEFINER_ACL_PRECHECK",
      "SERAI_DEPLOY_GATE"
    ]) {
      expect(script).toContain(`\${${override}:-`);
      expect(doc).toContain(override);
    }
  });

  it("expects the deploy SHA when it builds and the prior image commit when it reuses", () => {
    const source = spawnSync(bashExecutable(), ["-c", 'source "$1"; declare -f main', "bash", deployScript], {
      cwd: repoRoot,
      encoding: "utf8"
    });

    expect(source.stdout).toContain('EXPECTED_WEB_BUILD_COMMIT="$SHA"');
    expect(source.stdout).toContain('EXPECTED_WEB_BUILD_COMMIT="$WEB_IMAGE_SHA"');
  });

  it("always validates web build-time public config even when source layers are reusable", () => {
    const script = readFileSync(deployScript, "utf8");

    expect(script).not.toContain("docker compose up -d --no-build --force-recreate web");
    expect(script).toContain("validating cached image against current NEXT_PUBLIC build args");
    expect(script).toContain(
      "SERAI_BUILD_COMMIT='${EXPECTED_WEB_BUILD_COMMIT}' SERAI_COMMIT='${SHA}' SERAI_HARNESS_RELEASE='${HARNESS_RELEASE}' SERAI_HARNESS_BUNDLE='${HARNESS_BUNDLE}' docker compose up -d --build --force-recreate web"
    );
  });

  it("passes the build commit as a build arg on both build paths", () => {
    const script = readFileSync(deployScript, "utf8");
    const buildInvocations = script.match(/SERAI_BUILD_COMMIT='\$\{SHA\}'[^\n]*--build --force-recreate (web|mcp)/g) ?? [];

    expect(buildInvocations).toHaveLength(2);
  });

  // Before this, deploy.sh had no quality stage at all — it gated only on post-deploy signals,
  // so a commit could reach production with the guard red (bbdc6f8d did). A pre-flight gate run
  // by hand does not close it either: several agents commit into this checkout, so a gate at one
  // commit routinely ships a different one (observed: gated fb20150a, deployed bbdc6f8d after 15
  // commits landed mid-run).
  it("gates the deploy on a quality command before pushing", () => {
    const script = readFileSync(deployScript, "utf8");
    const source = spawnSync(bashExecutable(), ["-c", 'source "$1"; declare -p GATE; declare -f main', "bash", deployScript], {
      cwd: repoRoot,
      encoding: "utf8"
    });

    expect(source.status).toBe(0);
    // verify:prepush is the composed gate that includes typecheck/tests/builds — the
    // "is this code green" half the script previously never asked.
    expect(source.stdout).toContain("pnpm verify:prepush");
    expect(script).toContain('GATE="${SERAI_DEPLOY_GATE:-pnpm verify:prepush}"');
    // The gate must precede the push, or it would be verifying something already shipped.
    // Anchored on the isolation dispatch so it holds for both the worktree and inplace paths.
    expect(source.stdout.indexOf('case "$GATE_ISOLATION"'))
      .toBeLessThan(source.stdout.indexOf('git push origin "${SHA}:${BRANCH}"'));
  });

  it("refuses to ship a commit other than the one it gated", () => {
    // The race that makes a hand-run pre-flight gate worthless: HEAD moves under a long gate.
    const source = spawnSync(bashExecutable(), ["-c", 'source "$1"; declare -f main', "bash", deployScript], {
      cwd: repoRoot,
      encoding: "utf8"
    });

    expect(source.status).toBe(0);
    expect(source.stdout).toContain('gate_head="$(git rev-parse HEAD)"');
    expect(source.stdout).toContain('if [ "$gate_head" != "$SHA" ]; then');
    // A tree that goes dirty mid-gate is the same failure wearing different clothes.
    expect(source.stdout).toContain("tracked tree became dirty while the gate ran");
  });

  it("keeps the gate skip explicit and loud rather than silent", () => {
    const script = readFileSync(deployScript, "utf8");
    const source = spawnSync(bashExecutable(), ["-c", 'source "$1"; declare -f main', "bash", deployScript], {
      cwd: repoRoot,
      encoding: "utf8"
    });

    expect(script).toContain("SERAI_DEPLOY_GATE");
    // Skipping is a warn, never a silent default, and the default is never `none`.
    expect(source.stdout).toContain('if [ "$GATE" = \'none\' ]; then');
    expect(source.stdout).toMatch(/warn "SERAI_DEPLOY_GATE=none/);
    expect(script).not.toContain('GATE="${SERAI_DEPLOY_GATE:-none}"');
  });

  // Live 2026-07-27: prod served commit:null and harness "unknown" while the image label
  // still read bbdc6f8d. docker-compose.yml declares these as `${VAR:-}` (empty default) and
  // only deploy.sh's inline env ever supplied them, so ANY other `docker compose up` — including
  // the bare recreate docs/DEPLOY.md documents for the launch switch — blanked all three.
  describe("deploy metadata persistence", () => {
    beforeEach((context) => requireHostOpsScripts(context, deployMetadataOps));
    const metadataScript = deployMetadataOps.path;

    function writeMetadata(envPath: string, commit: string, release: string, bundle: string) {
      return spawnSync(bashExecutable(), [metadataScript, envPath, commit, release, bundle], {
        cwd: repoRoot,
        encoding: "utf8"
      });
    }

    it("is invoked on the host before any compose up", () => {
      const source = spawnSync(bashExecutable(), ["-c", 'source "$1"; declare -f main', "bash", deployScript], {
        cwd: repoRoot,
        encoding: "utf8"
      });

      expect(source.status).toBe(0);
      expect(source.stdout).toContain("scripts/host-write-deploy-metadata.sh");
      // Must precede the recreate, or the container it stamps is already gone.
      expect(source.stdout.indexOf("host-write-deploy-metadata.sh"))
        .toBeLessThan(source.stdout.indexOf("docker compose up -d --build --force-recreate web"));
    });

    it("persists the stamps into the compose-auto-loaded env file", () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-envtest-"));
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "SUPABASE_SERVICE_ROLE_KEY=sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx\n", { mode: 0o600 });

      expect(writeMetadata(envPath, "sha-1", "rel-1", "bundle-1").status).toBe(0);
      const body = readFileSync(envPath, "utf8");

      expect(body).toContain("SERAI_COMMIT=sha-1");
      expect(body).toContain("SERAI_HARNESS_RELEASE=rel-1");
      expect(body).toContain("SERAI_HARNESS_BUNDLE=bundle-1");
      rmSync(dir, { recursive: true, force: true });
    });

    it("never loses an unmanaged assignment — the file holds every production secret", () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-envtest-"));
      const envPath = join(dir, ".env");
      writeFileSync(envPath, [
        "SUPABASE_SERVICE_ROLE_KEY=sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
        "CLOUDFLARE_TUNNEL_TOKEN=cf-FAKE_TEST_TOKEN_yyyyyyyyyyyy",
        "SERAI_COMMIT=stale",
        "SERAI_MASTER_KEK=kek-FAKE_TEST_VALUE_zzzzzzzz"
      ].join("\n") + "\n", { mode: 0o600 });

      expect(writeMetadata(envPath, "sha-2", "rel-2", "bundle-2").status).toBe(0);
      const body = readFileSync(envPath, "utf8");

      expect(body).toContain("SUPABASE_SERVICE_ROLE_KEY=sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx");
      expect(body).toContain("CLOUDFLARE_TUNNEL_TOKEN=cf-FAKE_TEST_TOKEN_yyyyyyyyyyyy");
      expect(body).toContain("SERAI_MASTER_KEK=kek-FAKE_TEST_VALUE_zzzzzzzz");
      rmSync(dir, { recursive: true, force: true });
    });

    it("is idempotent — repeated deploys never accumulate duplicate keys", () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-envtest-"));
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "SECRET_A=1\n", { mode: 0o600 });

      for (const n of [1, 2, 3]) {
        expect(writeMetadata(envPath, `sha-${n}`, `rel-${n}`, `bundle-${n}`).status).toBe(0);
      }
      const body = readFileSync(envPath, "utf8");

      expect(body.match(/^SERAI_COMMIT=/gm)).toHaveLength(1);
      expect(body).toContain("SERAI_COMMIT=sha-3");
      expect(body).not.toContain("sha-1");
      rmSync(dir, { recursive: true, force: true });
    });

    it("does not glue a key onto a file that lacks a trailing newline", () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-envtest-"));
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "SECRET_B=2", { mode: 0o600 });

      expect(writeMetadata(envPath, "sha-4", "rel-4", "bundle-4").status).toBe(0);
      const body = readFileSync(envPath, "utf8");

      expect(body).toMatch(/^SECRET_B=2$/m);
      expect(body).not.toContain("SECRET_B=2SERAI");
      rmSync(dir, { recursive: true, force: true });
    });

    it("refuses to write rather than risk a truncated secrets file", () => {
      // The guard is a count check, so a missing file must abort instead of creating one.
      const dir = mkdtempSync(join(tmpdir(), "serai-envtest-"));
      const missing = join(dir, ".env");

      const result = writeMetadata(missing, "sha-5", "rel-5", "bundle-5");
      expect(result.status).not.toBe(0);
      expect(existsSync(missing)).toBe(false);
      rmSync(dir, { recursive: true, force: true });
    });
  });

  // Gating the shared checkout is unsound with more than one committer: an agent editing files
  // mid-gate changes what is being tested. In-place gating therefore had to abort on movement,
  // and with a 15-45min gate a deploy could never win the race — it paid the full gate, then
  // aborted at the last step, indefinitely. Pinning a detached worktree removes the race.
  describe("gate isolation", () => {
    let gateTempRoot = "";
    let gateRepoRoot = "";
    let gateSha = "";

    function gateWorktreePaths(worktreeList?: string): string[] {
      const list = worktreeList ?? spawnSync(
        "git",
        ["worktree", "list", "--porcelain"],
        { cwd: gateRepoRoot, encoding: "utf8" }
      ).stdout;
      return list
        .split("\n")
        .filter((line) => line.startsWith("worktree "))
        .map((line) => line.slice("worktree ".length))
        .filter((path) => path.startsWith(join(gateTempRoot, "serai-gate-")));
    }

    // Gate worktrees that exist independently of this suite. Under the default
    // SERAI_GATE_ISOLATION=worktree, scripts/deploy.sh runs this very suite inside a
    // /serai-gate-XXXXXX worktree, so an ABSOLUTE `git worktree list | grep serai-gate-`
    // counts the deploy's own worktree and can never reach 0 — which made the deploy
    // script structurally unable to pass its own gate. Only worktrees that appear
    // during a run are this suite's business.
    const ambientGateWorktrees = new Set<string>();
    beforeAll(() => {
      gateTempRoot = realpathSync(mkdtempSync(join(tmpdir(), "serai-deploy-gate-test-")));
      // Worktree creation cost scales with the checkout even though run_gate_in_worktree only
      // needs Git metadata and an executable gate. Keep the real deploy function under test,
      // but give it a two-commit repository containing one tiny tracked file.
      gateRepoRoot = join(gateTempRoot, "checkout");
      mkdirSync(gateRepoRoot);
      const git = (...args: string[]) => spawnSync("git", args, { cwd: gateRepoRoot, encoding: "utf8" });
      expect(git("init", "-q").status).toBe(0);
      expect(git("config", "user.name", "Serai Test").status).toBe(0);
      expect(git("config", "user.email", "serai-test@example.invalid").status).toBe(0);
      writeFileSync(join(gateRepoRoot, "fixture.txt"), "first\n");
      expect(git("add", "fixture.txt").status).toBe(0);
      expect(git("commit", "-q", "-m", "fixture: first").status).toBe(0);
      gateSha = git("rev-parse", "HEAD").stdout.trim();
      writeFileSync(join(gateRepoRoot, "fixture.txt"), "second\n");
      expect(git("commit", "-qam", "fixture: second").status).toBe(0);
      for (const path of gateWorktreePaths()) ambientGateWorktrees.add(path);
    });
    afterAll(() => {
      if (gateTempRoot) rmSync(gateTempRoot, { recursive: true, force: true });
    });

    function runGateInWorktree(gate: string): {
      result: SpawnSyncReturns<string>;
      headAfter: string;
      newGateWorktrees: number;
    } {
      // Stub pnpm so the test does not pay a real workspace install.
      const stubDir = mkdtempSync(join(tmpdir(), "serai-pnpmstub-"));
      const gateMarker = join(stubDir, "gate-started");
      const preexistingGateWorktrees = new Set(gateWorktreePaths());
      let createdGateWorktrees: string[] = [];
      writeFileSync(join(stubDir, "pnpm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      try {
        const result = spawnSync(
          bashExecutable(),
          [
            "-c",
            // `$$`, not `$BASHPID`: this assignment runs in the top-level `bash -c` shell, where the
            // two are equal, and bash 3.2 (macOS's /bin/bash) has no BASHPID. Under deploy.sh's
            // `set -u` the unset variable aborted the harness before the gate ever ran, so the
            // positive cases failed there and the "expect a non-zero exit" cases passed vacuously.
            // Reproduce Bash 3.2 even when PATH resolves a newer Bash.
            'source "$1"; unset BASHPID; GATE="$2"; DEPLOY_TEST_PARENT_PID="$$"; run_gate_in_worktree "$3"',
            "bash",
            deployScript,
            `printf 'started\\n' > "$DEPLOY_TEST_GATE_MARKER"; ${gate}`,
            gateSha
          ],
          {
            cwd: gateRepoRoot,
            encoding: "utf8",
            env: {
              ...process.env,
              TMPDIR: gateTempRoot,
              DEPLOY_TEST_GATE_MARKER: gateMarker,
              PATH: `${stubDir}:${process.env.PATH ?? ""}`
            }
          }
        );
        const headAfter = spawnSync("git", ["rev-parse", "HEAD"], { cwd: gateRepoRoot, encoding: "utf8" }).stdout.trim();
        createdGateWorktrees = gateWorktreePaths()
          .filter((path) => !preexistingGateWorktrees.has(path));
        expect(existsSync(gateMarker), "the test gate must run before checking its outcome").toBe(true);
        expect(readFileSync(gateMarker, "utf8")).toBe("started\n");
        return { result, headAfter, newGateWorktrees: createdGateWorktrees.length };
      } finally {
        for (const worktree of createdGateWorktrees) {
          spawnSync("git", ["worktree", "remove", "--force", worktree], { cwd: gateRepoRoot, encoding: "utf8" });
          rmSync(worktree, { recursive: true, force: true });
        }
        rmSync(stubDir, { recursive: true, force: true });
        spawnSync("git", ["worktree", "prune"], { cwd: gateRepoRoot, encoding: "utf8" });
      }
    }

    function gateWorktreesLeftBehind(): number {
      return gateWorktreePaths().filter((path) => !ambientGateWorktrees.has(path)).length;
    }

    it.each([
      ["empty", [], []],
      ["mixed", ["owned", "foreign", "unrelated"], ["owned"]],
      ["lookalike", ["lookalike"], []]
    ] as const)("lists only owned gate worktrees (%s)", (_kind, entries, expected) => {
      const paths = {
        owned: join(gateTempRoot, "serai-gate-owned"),
        foreign: join(tmpdir(), "serai-gate-ambient"),
        unrelated: join(gateTempRoot, "another-worktree"),
        lookalike: join(`${gateTempRoot}-sibling`, "serai-gate-foreign")
      };
      const list = entries.map((key) => `worktree ${paths[key]}\nHEAD fixture\ndetached\n`).join("\n");
      expect(gateWorktreePaths(list)).toEqual(expected.map((key) => paths[key]));
    });

    it("runs the gate without BASHPID, matching Bash 3.2", () => {
      const { result } = runGateInWorktree('test -z "${BASHPID:-}"');
      expect(result.status).toBe(0);
    }, 30_000);

    it("defaults to the isolated worktree, not the live tree", () => {
      const script = readFileSync(deployScript, "utf8");
      expect(script).toContain('GATE_ISOLATION="${SERAI_GATE_ISOLATION:-worktree}"');
    });

    it("runs the gate at the requested commit, not at whatever HEAD is", () => {
      const { result } = runGateInWorktree('bash -c "git rev-parse HEAD"');
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toContain(gateSha);
    }, 30_000);

    it("leaves the main checkout untouched while it runs", () => {
      const headBefore = spawnSync("git", ["rev-parse", "HEAD"], { cwd: gateRepoRoot, encoding: "utf8" }).stdout.trim();
      const { headAfter } = runGateInWorktree("true");
      expect(headAfter).toBe(headBefore);
      expect(headAfter).not.toBe(gateSha);
    }, 30_000);

    it("propagates a gate failure instead of deploying", () => {
      const { result } = runGateInWorktree("false");
      expect(result.status).not.toBe(0);
    }, 30_000);

    it.each([
      ["success", "true"],
      ["failure", "false"]
    ])("removes the worktree after gate %s", (_case, gate) => {
      runGateInWorktree(gate);
      expect(gateWorktreesLeftBehind()).toBe(0);
    }, 30_000);

    it("removes the worktree when the deploy process receives SIGTERM", () => {
      const { result, newGateWorktrees } = runGateInWorktree(
        'kill -TERM "$DEPLOY_TEST_PARENT_PID"'
      );
      expect(result.status).not.toBe(0);
      expect(newGateWorktrees).toBe(0);
    }, 30_000);

    it("skips the HEAD re-assertion when isolated, and keeps it in place", () => {
      const source = spawnSync(bashExecutable(), ["-c", 'source "$1"; declare -f main', "bash", deployScript], {
        cwd: repoRoot,
        encoding: "utf8"
      });
      // The abort exists only on the inplace path; under isolation it would be meaningless
      // because the gated tree cannot move.
      expect(source.stdout).toContain("run_gate_in_worktree");
      expect(source.stdout).toContain('gate_head="$(git rev-parse HEAD)"');
      expect(source.stdout.indexOf("inplace)")).toBeLessThan(source.stdout.indexOf('gate_head="$(git rev-parse HEAD)"'));
    });

    it("rejects an unknown isolation mode rather than silently guessing", () => {
      const source = spawnSync(bashExecutable(), ["-c", 'source "$1"; declare -f main', "bash", deployScript], {
        cwd: repoRoot,
        encoding: "utf8"
      });
      expect(source.stdout).toContain("unknown SERAI_GATE_ISOLATION");
    });

    it("pushes the gated commit by explicit refspec, never the bare branch", () => {
      // Bare `git push origin main` would carry along everything that landed while the gate
      // ran — shipping a tree that was never verified.
      const source = spawnSync(bashExecutable(), ["-c", 'source "$1"; declare -f main', "bash", deployScript], {
        cwd: repoRoot,
        encoding: "utf8"
      });
      expect(source.stdout).toContain('git push origin "${SHA}:${BRANCH}"');
      expect(source.stdout).not.toMatch(/git push origin "\$BRANCH"/);
    });
  });

  it("documents the force-build escape hatch in the script header", () => {
    const script = readFileSync(deployScript, "utf8");

    expect(script).toContain("SERAI_FORCE_BUILD=1");
    expect(script).toContain('FORCE_BUILD="${SERAI_FORCE_BUILD:-0}"');
  });
});

describe("image build-commit stamp", () => {
  it("bakes the build commit into both runtime stages as a label and env", () => {
    const image = readFileSync(dockerfile, "utf8");
    const runtimeBlock = dockerStage(image, "runtime");
    const mcpRuntimeBlock = dockerStage(image, "mcp-runtime");

    for (const block of [runtimeBlock, mcpRuntimeBlock]) {
      expect(block).toContain("ARG SERAI_BUILD_COMMIT=unknown");
      expect(block).toContain("ENV SERAI_BUILD_COMMIT=$SERAI_BUILD_COMMIT");
      expect(block).toContain("LABEL run.serai.build-commit=$SERAI_BUILD_COMMIT");
    }
  });

  it("declares the build stamp after every COPY so it cannot bust the Next.js layer", () => {
    // The reason SERAI_COMMIT was runtime-only in the first place was build-cache cost.
    // Keeping the ARG below the COPYs preserves that: only the trailing metadata layer
    // depends on the SHA, so a new commit never invalidates the expensive build.
    const image = readFileSync(dockerfile, "utf8");
    const runtimeBlock = dockerStage(image, "runtime");
    const mcpRuntimeBlock = dockerStage(image, "mcp-runtime");

    for (const block of [runtimeBlock, mcpRuntimeBlock]) {
      expect(block.lastIndexOf("COPY ")).toBeGreaterThan(-1);
      expect(block.lastIndexOf("COPY ")).toBeLessThan(block.indexOf("ARG SERAI_BUILD_COMMIT"));
    }
  });

  it("wires the build arg through compose for both built services", () => {
    const compose = readFileSync(composeFile, "utf8");
    const webBlock = compose.match(/\n  web:\n(?<body>[\s\S]*?)\n  tunnel:/)?.groups?.body ?? "";
    const mcpBlock = compose.match(/\n  mcp:\n(?<body>[\s\S]*?)\n\nnetworks:/)?.groups?.body ?? "";

    for (const block of [webBlock, mcpBlock]) {
      expect(block).toContain("SERAI_BUILD_COMMIT: ${SERAI_BUILD_COMMIT:-unknown}");
    }
  });
});

describe("deploy tool-catalog precheck failure classification", () => {
  beforeEach((context) => requireHostOpsScripts(context, deployOps));

  const reconcilerScript = resolve(repoRoot, "scripts/reconcile-native-tool-catalog.ts");

  // Fixtures are the shapes scripts/reconcile-native-tool-catalog.ts actually emits, not
  // invented text: main() writes the check summary with JSON.stringify(value, null, 2) on
  // stdout (hence the space after the colon), and its catch writes a compact
  // {"error":"tool_catalog_reconcile_failed",...} on stderr. deploy.sh captures both streams
  // into one string, so the classifier only ever sees the merged text.
  const driftOutput = JSON.stringify(
    {
      mode: "check",
      hasDrift: true,
      add: ["serai.memory.write"],
      update: [],
      conflicts: [],
      planHash: "f00dcafef00dcafe"
    },
    null,
    2
  );
  const noEnvOutput = JSON.stringify({
    error: "tool_catalog_reconcile_failed",
    message: "Catalog reconcile requires the Supabase runtime or a local SQLite store outside demo mode; resolved in-memory."
  });
  const noScopeOutput = JSON.stringify({
    error: "tool_catalog_reconcile_failed",
    message: "Missing scope: pass --workspace/--project or run from a bound repo."
  });
  const transportOutput = JSON.stringify({
    error: "tool_catalog_reconcile_failed",
    message: "store hydrate failed for facet tools table tool_catalog_entries: select failed: AbortError"
  });
  const brokenInvocationOutput = "ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command \"tsx\" not found";

  function classify(output: string): string {
    const result = spawnSync(
      bashExecutable(),
      ["-c", 'source "$1"; catalog_precheck_failure_kind "$2"', "bash", deployScript, output],
      { cwd: repoRoot, encoding: "utf8" }
    );

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    return result.stdout.trim();
  }

  function report(output: string): SpawnSyncReturns<string> {
    return spawnSync(
      bashExecutable(),
      ["-c", 'source "$1"; report_catalog_precheck_failure "$2"', "bash", deployScript, output],
      { cwd: repoRoot, encoding: "utf8" }
    );
  }

  it("keeps the fixtures honest against the reconciler that produces them", () => {
    const reconciler = readFileSync(reconcilerScript, "utf8");

    // The drift marker is the check-mode summary; the failure marker is the catch.
    expect(reconciler).toContain('mode: args.check ? "check" : "dry-run"');
    expect(reconciler).toContain('error: "tool_catalog_reconcile_failed"');
    expect(reconciler).toContain('resolved ${store.capabilities.backendKind}');
    // The drift fixture is the indented shape because this is how the summary is written today.
    // The classifier no longer depends on that indent (see the compact case below), but a
    // fixture that stopped mirroring the writer would be testing invented text.
    expect(reconciler).toContain("}, null, 2)");
  });

  it.each([
    ["a completed check that found drift", () => driftOutput, "drift"],
    ["no .env, so the runtime resolved in-memory", () => noEnvOutput, "unknown"],
    ["an unbound checkout with no scope", () => noScopeOutput, "unknown"],
    ["a transport failure during hydration", () => transportOutput, "unknown"],
    ["a broken pnpm/tsx invocation", () => brokenInvocationOutput, "unknown"],
    ["no output at all", () => "", "unknown"]
  ])("classifies %s", (_label, output, expected) => {
    expect(classify(output())).toBe(expected);
  });

  it("does not call a dry-run summary drift, indented or compact", () => {
    // Only `--check` proves anything about the live catalog; a dry run proves nothing.
    expect(classify(JSON.stringify({ mode: "dry-run", hasDrift: true }))).toBe("unknown");
    expect(classify(JSON.stringify({ mode: "dry-run", hasDrift: true }, null, 2))).toBe("unknown");
  });

  it("still claims drift when the check summary is written without an indent", () => {
    // The drift branch used to key on `"mode": "check"` with the space the indent produces, so
    // switching the reconciler's writer to compact JSON would have silently reclassified real
    // drift as "could not run" — the operator would be sent to restore .env while stale governed
    // tool rows were the actual problem. The marker must survive the serialiser's whitespace.
    const compact = JSON.stringify({ mode: "check", hasDrift: true, planHash: "f00dcafef00dcafe" });

    expect(compact).toContain('"mode":"check"');
    expect(classify(compact)).toBe("drift");
    expect(classify('{"hasDrift":true,"mode":"check"}')).toBe("drift");
  });

  it("reports a real drift finding as drift, with the reconcile remedy", () => {
    const result = report(driftOutput);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(driftOutput);
    expect(result.stderr).toContain("live tool catalog drifted from this tree's managed native seed");
    expect(result.stderr).toContain("pnpm catalog:reconcile");
    expect(result.stderr).toContain("SERAI_CATALOG_PRECHECK=off");
    expect(result.stderr).not.toContain("COULD NOT RUN");
  });

  it.each([
    ["no .env, so the runtime resolved in-memory", () => noEnvOutput],
    ["an unbound checkout with no scope", () => noScopeOutput],
    ["a transport failure during hydration", () => transportOutput],
    ["a broken pnpm/tsx invocation", () => brokenInvocationOutput]
  ])("reports %s as an unknown verdict, never as drift", (_label, output) => {
    const result = report(output());

    // Still fatal — the split changes what the deploy says, not whether it stops.
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(output());
    expect(result.stderr).toContain("COULD NOT RUN");
    expect(result.stderr).toContain("UNKNOWN");
    expect(result.stderr).toContain("SERAI_CATALOG_PRECHECK=off");
    // The misleading advice: `pnpm catalog:reconcile` would fail identically and show no diff.
    expect(result.stderr).not.toContain("drifted from this tree's managed native seed");
    expect(result.stderr).toMatch(/Running pnpm catalog:reconcile now would fail the same way/u);
  });

  it("routes the live precheck through the classifier instead of a single message", () => {
    const source = spawnSync(bashExecutable(), ["-c", 'source "$1"; declare -f main', "bash", deployScript], {
      cwd: repoRoot,
      encoding: "utf8"
    });

    expect(source.stdout).toContain('report_catalog_precheck_failure "$catalog_precheck_output"');
    // The check sequence itself is untouched: still check-only, still fatal, still the same command.
    expect(source.stdout).toContain("reconcile-native-tool-catalog.ts --check");
    expect(source.stdout).not.toContain("live tool catalog drifted from this tree");
  });
});

// W-40-14 / DB-2: the live SECURITY DEFINER ACL guard runs read-only as a deploy precheck, with
// the catalog precheck's env handling. These run the REAL run_definer_acl_precheck from a scratch
// cwd whose scripts/check-definer-acl.mjs is a stub, so every verdict path is exercised without a
// database.
describe("deploy SECURITY DEFINER ACL precheck (W-40-14)", () => {
  beforeEach((context) => requireHostOpsScripts(context, deployOps));

  function runPrecheck(
    stub: string,
    options: { env?: Record<string, string>; dotenv?: string; after?: string } = {}
  ): SpawnSyncReturns<string> & { stubRan: boolean } {
    const dir = mkdtempSync(join(tmpdir(), "serai-deploy-definer-"));
    try {
      mkdirSync(join(dir, "scripts"));
      writeFileSync(
        join(dir, "scripts", "check-definer-acl.mjs"),
        `import { writeFileSync } from "node:fs";\nwriteFileSync("stub-ran", "1");\n${stub}\n`,
        "utf8"
      );
      if (options.dotenv !== undefined) writeFileSync(join(dir, ".env"), options.dotenv, "utf8");
      const result = spawnSync(
        bashExecutable(),
        ["-c", `source "$1"; run_definer_acl_precheck; echo precheck-returned; ${options.after ?? ""}`, "bash", deployScript],
        // A minimal env on purpose: nothing from the caller's shell (credentials, an ambient
        // SERAI_DEFINER_ACL_PRECHECK) may decide the verdict.
        {
          cwd: dir,
          encoding: "utf8",
          env: { ...options.env, PATH: process.env.PATH ?? "", HOME: dir, NODE_ENV: "test" as const }
        }
      );
      return { ...result, stubRan: existsSync(join(dir, "stub-ran")) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("passes a clean attestation through and keeps going", () => {
    const result = runPrecheck('console.log("OK: 62 rpc-reachable SECURITY DEFINER functions");');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("OK: 62 rpc-reachable SECURITY DEFINER functions");
    expect(result.stdout).toContain("precheck-returned");
  });

  it("stops the deploy on reported drift, with the migration remedy", () => {
    const result = runPrecheck(
      'console.error("DRIFT: 1 SECURITY DEFINER ACL/exposure violation(s):"); process.exit(1);'
    );

    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("precheck-returned");
    expect(result.stderr).toContain("DRIFT: 1 SECURITY DEFINER ACL/exposure violation(s):");
    expect(result.stderr).toContain("live SECURITY DEFINER ACL or schema CREATE drift (listed above)");
    expect(result.stderr).toContain("pnpm db:push:exact");
    expect(result.stderr).not.toContain("COULD NOT ATTEST");
  });

  // C10: the guard's exit 1 now also covers a schema that grants CREATE to an untrusted role. The
  // die line must name that cause and its only remedy (a revoke migration): the function allowlist
  // cannot express schema CREATE, so it is offered for the function case alone.
  it("names both drift causes, and offers the allowlist only for a function grant", () => {
    const result = runPrecheck(
      'console.error("DRIFT: 1 SECURITY DEFINER ACL/exposure violation(s):\\n  - schema public  -> grants CREATE to anon"); process.exit(1);'
    );

    expect(result.status).toBe(1);
    const die = result.stderr.slice(result.stderr.indexOf("live SECURITY DEFINER ACL or schema CREATE drift"));
    expect(die).toMatch(/A definer RPC callable beyond its reviewed callers[^.]*: fix it in a NEW migration applied with pnpm db:push:exact, or allowlist a reviewed function grant in scripts\/check-definer-acl\.mjs\./);
    expect(die).toMatch(/A schema that grants CREATE to PUBLIC\/anon\/authenticated: revoke it in a NEW migration applied with pnpm db:push:exact \(revoke create on schema <schema> from public, anon, authenticated\); the same for CREATE on the database \(revoke create on database <database> from public, anon, authenticated\)\./);
    // The guard now skips schemas the platform owns; that list must never read as a way to accept drift.
    expect(die).toContain("No allowlist covers a flagged schema or database CREATE: the platform-owned schema list in the guard is not a remedy.");
    expect(die).toContain("SERAI_DEFINER_ACL_PRECHECK=off");
  });

  it.each([
    ["an empty or truncated inventory (exit 2)", 'console.error("INCOMPLETE: 1 problem(s)"); process.exit(2);', "exit 2"],
    ["an uncaught error (exit 1 without a DRIFT report)", 'throw new Error("fetch failed");', "exit 1"]
  ])("stops the deploy on %s as unattested, never as drift", (_label, stub, exitText) => {
    const result = runPrecheck(stub);

    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("precheck-returned");
    expect(result.stderr).toContain(`COULD NOT ATTEST the live catalog (${exitText}`);
    expect(result.stderr).toContain("SERAI_DEFINER_ACL_PRECHECK=off");
    expect(result.stderr).not.toContain("drift (listed above)");
  });

  it("hands the check the checkout's .env without leaking it into the deploy shell", () => {
    const result = runPrecheck(
      'if (process.env.SUPABASE_PROJECT_REF !== "fixture-project-ref") process.exit(2); console.log("OK: env seen");',
      { dotenv: "SUPABASE_PROJECT_REF=fixture-project-ref\n", after: 'echo "ref-in-shell=${SUPABASE_PROJECT_REF:-unset}"' }
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("OK: env seen");
    expect(result.stdout).toContain("ref-in-shell=unset");
  });

  it("skips the check loudly only when explicitly switched off", () => {
    const result = runPrecheck("process.exit(2);", { env: { SERAI_DEFINER_ACL_PRECHECK: "off" } });

    expect(result.status).toBe(0);
    expect(result.stubRan).toBe(false);
    expect(result.stderr).toContain("SERAI_DEFINER_ACL_PRECHECK=off");
    expect(result.stdout).toContain("precheck-returned");
  });

  it("runs from main after the catalog precheck and before the quality gate", () => {
    const main = spawnSync(bashExecutable(), ["-c", 'source "$1"; declare -f main', "bash", deployScript], {
      cwd: repoRoot,
      encoding: "utf8"
    }).stdout;
    const catalog = main.indexOf("reconcile-native-tool-catalog.ts --check");
    const definer = main.indexOf("run_definer_acl_precheck");
    const gate = main.indexOf("SERAI_DEPLOY_GATE=none");

    expect(catalog).toBeGreaterThanOrEqual(0);
    expect(definer).toBeGreaterThan(catalog);
    expect(gate).toBeGreaterThan(definer);
  });
});
