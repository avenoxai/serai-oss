#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected argument: ${token}`);
    }
    const key = token.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      args[key] = "true";
      continue;
    }
    args[key] = next;
    index += 1;
  }
  return args;
}

function slugify(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 80);
}

function requireArg(args, key) {
  const value = args[key];
  if (!value) throw new Error(`Missing required --${key}`);
  return String(value);
}

function splitList(value) {
  if (!value) return [];
  return String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

async function findSeraiConfig(startDir) {
  let dir = path.resolve(startDir);
  while (true) {
    const configPath = path.join(dir, ".serai", "config.json");
    try {
      const raw = await readFile(configPath, "utf8");
      return { config: JSON.parse(raw), configPath };
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw new Error(`Failed to read ${configPath}: ${error.message}`);
      }
    }

    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

async function resolveWorkspaceId(args) {
  if (args.workspace) return String(args.workspace);

  const discovered = await findSeraiConfig(process.cwd());
  if (discovered?.config?.workspace) {
    return String(discovered.config.workspace);
  }

  throw new Error("Missing required --workspace (no .serai/config.json with workspace found from the current directory)");
}

const args = parseArgs(process.argv.slice(2));
const name = requireArg(args, "name");
const description = requireArg(args, "description");
const trigger = requireArg(args, "trigger");
const workspaceId = await resolveWorkspaceId(args);
const projectId = args.project ? String(args.project) : undefined;
const actorId = String(args.actor ?? "agent_unknown");
const scope = projectId ? "project" : "global";
const receipts = splitList(args.receipts);
const action = String(args.action ?? "create-umbrella-skill");
const targetSkill = args.targetSkill ? String(args.targetSkill) : undefined;
const supportFiles = splitList(args.supportFiles);
// P1.R1: default to the agent-discovered `.agents/skills` root (Codex/Claude Code
// auto-load from it) instead of the legacy un-discovered `.agent-hub/skills`.
const outRoot = path.resolve(String(args.out ?? ".agents/skills"));
const slug = slugify(args.slug ?? name);

if (!slug) throw new Error("Skill name produced an empty slug.");
for (const file of supportFiles) {
  if (path.isAbsolute(file) || file.includes("..") || !/^(references|templates|scripts|assets)\//.test(file)) {
    throw new Error(`Unsafe support file path: ${file}`);
  }
}

const skillDir = path.join(outRoot, slug);
const skillPath = path.join(skillDir, "SKILL.md");
const manifestPath = path.join(skillDir, "manifest.json");
const createdAt = new Date().toISOString();

const receiptBlock = receipts.length > 0 ? receipts.map((id) => `- ${id}`).join("\n") : "- receipts_missing: add source receipt IDs before promotion";

const markdown = `---
name: ${slug}
description: ${description}
---

# ${name}

## Trigger

${trigger}

## Scope

- Workspace: ${workspaceId}
${projectId ? `- Project: ${projectId}` : "- Project: global"}
- Scope: ${scope}
- Origin: agent-generated Serai skill candidate
- Forge action: ${action}
${targetSkill ? `- Target skill: ${targetSkill}` : "- Target skill: none"}

## Required Context

- Fetch a fresh Serai context bundle before acting.
- Inspect scoped memories, facts, active skills, available tools, approvals, and recent receipts.
- Use hub-routed tools when credentials, external systems, connected SaaS accounts, or destructive/write actions are involved.

## Procedure

1. Run the session start or prompt hook for the current agent surface.
2. Confirm the workspace/project scope and approval policy.
3. Before each meaningful tool call, run the pre-tool hook.
4. If approval is required, stop and request approval before executing.
5. After each meaningful tool call, record a post-tool receipt.
6. Write memory only for durable facts, preferences, constraints, or project knowledge.
7. At session end, propose or update a Serai skill, or record an explicit no_skill_reason.
8. Prefer updating loaded or existing umbrella skills; use support files for long details.

## Support Files

${supportFiles.length > 0 ? supportFiles.map((file) => `- ${file}`).join("\n") : "- none"}

## Policy

- Do not place raw credentials, OAuth tokens, API keys, or copied .mcp.json contents in this skill.
- Use vault or provider references for secrets.
- Treat receipts as audit state, memory as durable facts, and skills as procedural memory.
- Agents may receive scoped plaintext excerpts, never durable decrypt keys.

## Verification

- Confirm relevant receipts exist.
- Confirm gated actions were approved or blocked.
- Confirm no raw secret was written into the skill.
- Confirm the final response names the skill action.

## Evidence Receipts

${receiptBlock}
`;

const manifest = {
  name: slug,
  version: "0.1.0",
  description,
  scope,
  workspaceId,
  projectId,
  source: {
    type: "local",
    uri: `.agents/skills/${slug}`
  },
  compatibility: ["codex", "claude-code", "hermes", "openclaw", "mcp"],
  requiredSecrets: [],
  requiredTools: ["hub_get_context", "hub_hook_event", "hub_record_receipt", "hub_propose_skill"],
  riskLevel: "write",
  status: "candidate",
  origin: "agent",
  actorId,
  forgeAction: action,
  targetSkill,
  supportFiles,
  sourceReceiptIds: receipts,
  createdAt
};

await mkdir(skillDir, { recursive: true });
await writeFile(skillPath, markdown, "utf8");
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

process.stdout.write(
  `${JSON.stringify(
    {
      slug,
      skillDir,
      skillPath,
      manifestPath,
      sourceReceiptIds: receipts
    },
    null,
    2
  )}\n`
);
