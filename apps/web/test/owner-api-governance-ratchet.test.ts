import { readdirSync, readFileSync, statSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

type Handler = {
  file: string;
  method: string;
  block: string;
};

const ownerApiRoot = fileURLToPath(new URL("../app/api/owner/v1/", import.meta.url));
const MUTATING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

const expectedMutations = [
  { file: "agents/[enrollmentId]/route.ts", method: "DELETE", toolName: "owner_api_revoke_agent" },
  { file: "agents/bind/route.ts", method: "POST", toolName: "owner_api_bind_agent" },
  { file: "agents/claim/route.ts", method: "POST", toolName: "owner_api_claim_agent" },
  { file: "agents/enroll/route.ts", method: "POST", toolName: "owner_api_enroll_agent" },
  { file: "members/[memberId]/route.ts", method: "DELETE", toolName: "owner_api_disable_member" },
  { file: "members/[memberId]/route.ts", method: "PATCH", toolName: "owner_api_change_member_role" },
  { file: "members/route.ts", method: "POST", toolName: "owner_api_invite_member" },
  { file: "projects/[projectId]/route.ts", method: "PATCH", toolName: "owner_api_rename_project" },
  { file: "projects/route.ts", method: "POST", toolName: "owner_api_create_project" },
  { file: "templates/install/route.ts", method: "POST", toolName: "owner_api_install_agent_template" },
  { file: "workspaces/[workspaceId]/route.ts", method: "PATCH", toolName: "owner_api_rename_workspace" },
  { file: "workspaces/route.ts", method: "POST", toolName: "owner_api_create_workspace" }
];

function ownerRouteFiles(dir = ownerApiRoot): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = `${dir}/${entry}`;
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...ownerRouteFiles(full));
    } else if (entry === "route.ts") {
      out.push(full);
    }
  }
  return out.sort();
}

function routePath(file: string): string {
  return relative(ownerApiRoot, file).split(/[\\/]/).join("/");
}

function handlersForFile(file: string): Handler[] {
  const source = readFileSync(file, "utf8");
  const matches = [...source.matchAll(/^export\s+async\s+function\s+([A-Z]+)\b/gm)];
  return matches.map((match, index) => {
    const next = matches[index + 1];
    return {
      file: routePath(file),
      method: match[1]!,
      block: source.slice(match.index, next?.index ?? source.length)
    };
  });
}

function mutationKey(handler: Pick<Handler, "file" | "method">): string {
  return `${handler.file} ${handler.method}`;
}

describe("owner API governance ratchet", () => {
  it("requires every owner-key mutating handler to write the expected receipt tool", () => {
    const handlers = ownerRouteFiles().flatMap(handlersForFile);
    const mutatingHandlers = handlers
      .filter((handler) => MUTATING_METHODS.has(handler.method))
      .sort((left, right) => mutationKey(left).localeCompare(mutationKey(right)));

    expect(mutatingHandlers.map(({ file, method }) => ({ file, method }))).toEqual(
      expectedMutations.map(({ file, method }) => ({ file, method }))
    );

    for (const expected of expectedMutations) {
      const handler = mutatingHandlers.find(
        (item) => item.file === expected.file && item.method === expected.method
      );
      expect(handler, mutationKey(expected)).toBeDefined();
      expect(handler!.block, mutationKey(expected)).toContain("recordOwnerApiKeyReceipt(");
      expect(handler!.block, mutationKey(expected)).toContain(`toolName: "${expected.toolName}"`);
      if (expected.toolName === "owner_api_install_agent_template") {
        expect(handler!.block, mutationKey(expected)).toContain("authorizeWebViewer(");
      }
    }
  });
});
