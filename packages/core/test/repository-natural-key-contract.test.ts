import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  NATURAL_KEY_POLICIES,
  NATURAL_KEY_POLICY_REGISTRY
} from "../src/supabase/natural-key-policy.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const migrationsDir = join(repoRoot, "supabase", "migrations");
const repositoriesDir = join(here, "..", "src", "supabase", "repositories");

interface UniqueConstraintEvidence {
  table: string;
  evidence: string;
}

function stripSqlComments(sql: string): string {
  let result = "";
  let quoted = false;
  for (let index = 0; index < sql.length; index += 1) {
    const character = sql[index]!;
    if (character === "'" && quoted && sql[index + 1] === "'") {
      result += "''";
      index += 1;
      continue;
    }
    if (character === "'") quoted = !quoted;
    if (!quoted && character === "-" && sql[index + 1] === "-") {
      while (index < sql.length && sql[index] !== "\n") index += 1;
      result += "\n";
      continue;
    }
    if (!quoted && character === "/" && sql[index + 1] === "*") {
      index += 2;
      while (index < sql.length && !(sql[index] === "*" && sql[index + 1] === "/")) index += 1;
      index += 1;
      continue;
    }
    result += character;
  }
  return result;
}

function topLevelSegments(body: string): string[] {
  const segments: string[] = [];
  let current = "";
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index]!;
    if (character === "'" && body[index - 1] !== "\\") quoted = !quoted;
    if (!quoted) {
      if (character === "(") depth += 1;
      else if (character === ")") depth -= 1;
      else if (character === "," && depth === 0) {
        segments.push(current.trim());
        current = "";
        continue;
      }
    }
    current += character;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function matchingParen(sql: string, openingIndex: number, file: string): number {
  let depth = 0;
  let quoted = false;
  for (let index = openingIndex; index < sql.length; index += 1) {
    const character = sql[index]!;
    if (character === "'" && quoted && sql[index + 1] === "'") {
      index += 1;
      continue;
    }
    if (character === "'" && sql[index - 1] !== "\\") quoted = !quoted;
    if (quoted) continue;
    if (character === "(") depth += 1;
    if (character === ")" && --depth === 0) return index;
  }
  throw new Error(`Unclosed SQL parenthesis in ${file} at offset ${openingIndex}: ${sql.slice(openingIndex - 80, openingIndex + 160)}`);
}

function compactEvidence(file: string, statement: string): string {
  return `${file}: ${statement.replace(/\s+/g, " ").trim().slice(0, 220)}`;
}

function migrationContract(): { liveTables: Set<string>; uniqueConstraints: UniqueConstraintEvidence[] } {
  const liveTables = new Set<string>();
  const uniqueByName = new Map<string, UniqueConstraintEvidence>();
  const inlineUnique = new Map<string, UniqueConstraintEvidence[]>();
  const files = readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort();

  for (const file of files) {
    const sql = stripSqlComments(readFileSync(join(migrationsDir, file), "utf8")).toLowerCase();

    const tableOperations = [
      ...[...sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?"?([a-z0-9_]+)"?\s*\(/g)]
        .map((match) => ({ index: match.index, action: "create" as const, table: match[1]! })),
      ...[...sql.matchAll(/drop\s+table\s+(?:if\s+exists\s+)?(?:public\.)?"?([a-z0-9_]+)"?/g)]
        .map((match) => ({ index: match.index, action: "drop" as const, table: match[1]! }))
    ].sort((left, right) => left.index - right.index);
    for (const operation of tableOperations) {
      if (operation.action === "create") liveTables.add(operation.table);
      else liveTables.delete(operation.table);
    }

    for (const match of sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?"?([a-z0-9_]+)"?\s*\(/g)) {
      const table = match[1]!;
      const openingIndex = match.index + match[0].lastIndexOf("(");
      const closingIndex = matchingParen(sql, openingIndex, file);
      const body = sql.slice(openingIndex + 1, closingIndex);
      const constraints = topLevelSegments(body)
        .filter((segment) => /(?:^|\s)(?:constraint\s+[a-z0-9_]+\s+)?unique\s*\(/.test(segment))
        .map((segment) => ({ table, evidence: compactEvidence(file, segment) }));
      inlineUnique.set(table, [...(inlineUnique.get(table) ?? []), ...constraints]);
    }

    for (const match of sql.matchAll(/create\s+unique\s+index\s+(?:if\s+not\s+exists\s+)?"?([a-z0-9_]+)"?\s+on\s+(?:public\.)?"?([a-z0-9_]+)"?[\s\S]*?;/g)) {
      uniqueByName.set(match[1]!, {
        table: match[2]!,
        evidence: compactEvidence(file, match[0])
      });
    }

    for (const match of sql.matchAll(/alter\s+table\s+(?:if\s+exists\s+)?(?:public\.)?"?([a-z0-9_]+)"?[\s\S]*?add\s+constraint\s+"?([a-z0-9_]+)"?\s+unique\s*\([^;]+;/g)) {
      uniqueByName.set(match[2]!, {
        table: match[1]!,
        evidence: compactEvidence(file, match[0])
      });
    }

    // Historical constraints remain useful evidence even when a later migration replaces
    // an index with an equivalent definition. The live-table intersection below removes
    // genuinely retired tables without losing renamed/rebuilt natural identities.
  }

  return {
    liveTables,
    uniqueConstraints: [
      ...[...inlineUnique.values()].flat(),
      ...uniqueByName.values()
    ].filter((constraint) => liveTables.has(constraint.table))
  };
}

function repositoryPersistTables(): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const file of readdirSync(repositoriesDir).filter((name) => name.endsWith(".ts")).sort()) {
    const source = readFileSync(join(repositoriesDir, file), "utf8");
    const tables = new Set<string>();
    for (const match of source.matchAll(/ctx\.upsert\(\s*["']([a-z0-9_]+)["']/g)) tables.add(match[1]!);
    for (const match of source.matchAll(/\.from\(\s*["']([a-z0-9_]+)["']\s*\)([\s\S]{0,500}?)(?:\.insert|\.upsert|\.update|\.delete)\s*\(/g)) {
      tables.add(match[1]!);
    }
    for (const table of tables) result.set(table, [...(result.get(table) ?? []), file]);
  }
  return result;
}

describe("repository natural-key policy registry", () => {
  const { liveTables, uniqueConstraints } = migrationContract();
  const persistTables = repositoryPersistTables();
  const constrainedPersistTables = new Map<string, UniqueConstraintEvidence[]>();
  for (const constraint of uniqueConstraints) {
    if (!persistTables.has(constraint.table)) continue;
    constrainedPersistTables.set(constraint.table, [
      ...(constrainedPersistTables.get(constraint.table) ?? []),
      constraint
    ]);
  }

  it("registers every repository-persisted table with a live non-primary unique constraint", () => {
    const registeredPairs = new Set(NATURAL_KEY_POLICY_REGISTRY.map((entry) => `${entry.table}:${entry.persistPath}`));
    const missingPairs = [...constrainedPersistTables]
      .flatMap(([table, constraints]) => persistTables.get(table)!.map((persistPath) => ({ table, persistPath, constraints })))
      .filter(({ table, persistPath }) => !registeredPairs.has(`${table}:${persistPath}`));
    const missing = missingPairs
      .map(({ table, persistPath, constraints }) => [
        `${table} (persisted by ${persistPath})`,
        ...constraints.map((constraint) => `  - ${constraint.evidence}`),
        `  Register one policy: ${NATURAL_KEY_POLICIES.join(" | ")}`
      ].join("\n"));
    expect(
      missing,
      `Unregistered natural-key persist paths (${missingPairs.map(({ table, persistPath }) => `${table}:${persistPath}`).join(", ")}):\n${missing.join("\n")}`
    ).toEqual([]);
  });

  it("contains no duplicate or zombie registry entries", () => {
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const entry of NATURAL_KEY_POLICY_REGISTRY) {
      const key = `${entry.table}:${entry.persistPath}`;
      if (seen.has(key)) duplicates.push(key);
      seen.add(key);
      expect(liveTables.has(entry.table), `${key} is not a live migration table`).toBe(true);
    }
    expect(duplicates, `Duplicate registry entries: ${duplicates.join(", ")}`).toEqual([]);
  });

  it("keys the skill-sync ledger on the owning install, with the legacy tuple as the stated fallback", () => {
    const ledger = NATURAL_KEY_POLICY_REGISTRY.find(
      (entry) => entry.table === "skill_sync_state" && entry.persistPath === "skills.ts"
    );
    expect(ledger).toBeDefined();
    // A1: the install belongs IN the key. Without it two enrollments that see the same absolute
    // root path share one base sha and oscillate, which is the bug this registry entry documents.
    expect(ledger?.naturalKey).toContain("enrollment_id");
    expect(ledger?.naturalKey).toContain("workspace_id + enrollment_id + surface + root_path + slug");
    // …and the pre-migration tuple stays named, because the writer really does still use it.
    expect(ledger?.naturalKey).toContain("workspace_id + surface + root_path + slug");
    expect(ledger?.naturalKey).toContain("while the retained legacy unique index remains");
    expect(ledger?.naturalKey).not.toContain("while 20260912000100 is unapplied");
    expect(ledger?.policy).toBe("conflict-target");
    expect(ledger?.evidence).toContain(
      "supabase/migrations/20260912000100_skill_sync_state_per_install.sql:29-33"
    );
    expect(ledger?.evidence).toContain("supabase/migrations/20260611010200_skill_sync_state.sql:23");
  });

  it("assigns scratchpad uniqueness-race healing to the repository CAS retry loop", () => {
    const scratchpad = NATURAL_KEY_POLICY_REGISTRY.find(
      (entry) => entry.table === "scratchpad_notes" && entry.persistPath === "scratchpad.ts"
    );
    expect(scratchpad).toBeDefined();
    expect(scratchpad?.rationale).toContain("scratchpad_intake_atomic_v2 raises SQLSTATE 40001");
    expect(scratchpad?.rationale).toContain("repository re-probes the durable winner and retries");
    expect(scratchpad?.evidence).toContain(
      "packages/core/src/supabase/repositories/scratchpad-cas.ts"
    );
    expect(scratchpad?.rationale).not.toContain(
      "resolves the durable winner after a matching uniqueness race"
    );
  });
});
