import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createDemoDataset, isPublicOperationName, publicOperationContracts } from "@serai/core";
import { describe, expect, it } from "vitest";
import { normalizeGovernedMcpToolInput } from "../src/governed-input.js";

function advertisedFields(inputSchema: Record<string, unknown>): Set<string> {
  const properties = inputSchema.properties;
  if (properties && typeof properties === "object" && !Array.isArray(properties)) {
    return new Set(Object.keys(properties));
  }
  return new Set(Object.keys(inputSchema));
}

function propertyName(node: ts.ObjectLiteralElementLike): string | undefined {
  if (ts.isShorthandPropertyAssignment(node)) return node.name.text;
  if (!ts.isPropertyAssignment(node) && !ts.isMethodDeclaration(node)) return undefined;
  if (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) || ts.isNumericLiteral(node.name)) {
    return node.name.text;
  }
  return undefined;
}

describe("normalizeGovernedMcpToolInput", () => {
  it("strips envelope-only scope and object-literal undefined values", () => {
    expect(normalizeGovernedMcpToolInput(
      { namespace: "string", subject: "string", content: "string" },
      {
        projectId: "proj_serai",
        namespace: "dogfood",
        subject: "catalog closure",
        content: "scope stays in the invocation envelope",
        confidence: undefined
      }
    )).toEqual({
      namespace: "dogfood",
      subject: "catalog closure",
      content: "scope stays in the invocation envelope"
    });
  });

  it("preserves a dual-purpose envelope field when the compact target schema advertises it", () => {
    expect(normalizeGovernedMcpToolInput(
      { projectId: "string", name: "string" },
      { projectId: "proj_serai", name: "Serai" }
    )).toEqual({ projectId: "proj_serai", name: "Serai" });
  });

  it("recognizes advertised fields in raw JSON Schema properties", () => {
    expect(normalizeGovernedMcpToolInput(
      { type: "object", properties: { runId: { type: "string" }, value: { type: "number" } } },
      { runId: "run_1", approvalId: "appr_1", value: 3 }
    )).toEqual({ runId: "run_1", value: 3 });
  });

  it("does not hide authored non-envelope typos from catalog validation", () => {
    expect(normalizeGovernedMcpToolInput(
      { limit: "number?" },
      { limti: 10 }
    )).toEqual({ limti: 10 });
  });

  it("keeps every governed MCP wrapper payload within its resolved catalog contract", () => {
    const dataset = createDemoDataset();
    const toolsByName = new Map(dataset.tools.map((tool) => [tool.name, tool]));
    const toolsDir = fileURLToPath(new URL("../src/tools/", import.meta.url));
    const violations: string[] = [];
    const observedModules = new Set<string>();
    const observedTargets = new Set<string>();
    let governedCallCount = 0;

    for (const filename of readdirSync(toolsDir).filter((name) => name.endsWith(".ts")).sort()) {
      const path = `${toolsDir}/${filename}`;
      const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === "invokeGovernedMcpTool"
        ) {
          governedCallCount += 1;
          observedModules.add(filename);
          const targetNode = node.arguments[1];
          const payloadNode = node.arguments[2];
          const location = `${filename}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
          // The shared public-operation selector forwards exactly the contract's declared domain
          // fields for the SAME literal target; every one of those keys is checked below.
          const selectorTarget = payloadNode && ts.isCallExpression(payloadNode) &&
            ts.isIdentifier(payloadNode.expression) && payloadNode.expression.text === "selectPublicOperationInput" &&
            payloadNode.arguments[0] && ts.isStringLiteral(payloadNode.arguments[0])
            ? payloadNode.arguments[0].text
            : undefined;
          if (!targetNode || !ts.isStringLiteral(targetNode)) {
            violations.push(`${location} uses a non-literal governed target`);
          } else if (selectorTarget !== undefined && (selectorTarget !== targetNode.text || !isPublicOperationName(selectorTarget))) {
            violations.push(`${location} (${targetNode.text}) selects public-operation fields for ${selectorTarget}`);
          } else if (selectorTarget === undefined && (!payloadNode || !ts.isObjectLiteralExpression(payloadNode))) {
            violations.push(`${location} (${targetNode.text}) uses a non-object-literal payload`);
          } else {
            observedTargets.add(targetNode.text);
            const target = toolsByName.get(targetNode.text);
            if (!target) {
              violations.push(`${location} has no catalog entry for ${targetNode.text}`);
            } else {
              const authored: Record<string, unknown> = {};
              const authoredKeys = selectorTarget !== undefined && isPublicOperationName(selectorTarget)
                ? Object.keys(publicOperationContracts[selectorTarget])
                : (payloadNode as ts.ObjectLiteralExpression).properties.map((element) => propertyName(element));
              for (const key of authoredKeys) {
                if (!key) {
                  violations.push(`${location} (${targetNode.text}) has a payload key that cannot be statically verified`);
                  continue;
                }
                // A concrete sentinel models the key when supplied. Optional undefined values are
                // already proven to disappear by the normalization unit test above.
                authored[key] = true;
              }
              const normalized = normalizeGovernedMcpToolInput(target.inputSchema, authored);
              const advertised = advertisedFields(target.inputSchema);
              for (const key of Object.keys(normalized)) {
                if (!advertised.has(key)) {
                  violations.push(`${location} (${targetNode.text}) authors unadvertised key ${key}`);
                }
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }

    // This is the semantic call-expression count. A raw text count is higher because each module
    // also imports the helper (and one comment names it); pin the AST inventory, not those mentions.
    // 97 after autoskill-0912 W2: hub_propose_skill + hub_add_skill collapsed into the
    // single hub_skill_save call site, and the plan/apply sync pair collapsed into
    // hub_skill_sync (whose dry-run half is in-process and ungoverned by design).
    expect(governedCallCount).toBe(97);
    expect([...observedModules].sort()).toEqual([
      "approvals.ts",
      "connectors.ts",
      "crew.ts",
      "documents.ts",
      "elevation.ts",
      "encryption.ts",
      "goals.ts",
      "memory.ts",
      "operations.ts",
      "runs.ts",
      "sharing.ts",
      "skills.ts",
      "souls.ts",
      "tools.ts",
      "triggers.ts",
      "versions.ts",
      "war-room.ts",
      "workflows.ts"
    ]);
    const requiredTargets = [
      "hub.append_run_event",
      "hub.ask_delegation_question",
      "hub.create_document",
      "hub.create_goal",
      "hub.create_seat_profile",
      "hub.create_soul_profile",
      "hub.dataset_ingest",
      "hub.diagnostics",
      "hub.operation_cycle_close",
      "hub.register_trigger",
      "hub.set_mode"
    ];
    expect(requiredTargets.filter((target) => !observedTargets.has(target))).toEqual([]);
    expect(violations).toEqual([]);
  });
});
