import { describe, expect, it } from "vitest";
import {
  agentSurfaceArrayField,
  agentSurfaceField,
  booleanField,
  enumField,
  integrationProviderField,
  numberField,
  optionalRecordField,
  positiveIntegerField,
  receiptStatusField,
  recordArrayField,
  recordField,
  recordInput,
  requireNumberField,
  requireOneStringField,
  requireRiskLevelField,
  requireStringField,
  requiredEnumField,
  resourceKindField,
  resourceVersionOperationField,
  riskLevelField,
  stringArrayField,
  stringField,
  stringRecordField
} from "../src/tool-executors/field-parsers.js";

describe("tool executor field parsers", () => {
  it("normalizes raw input into a record only for non-array objects", () => {
    const input = { name: "hub", value: 1 };

    expect(recordInput(input)).toBe(input);
    expect(recordInput(null)).toEqual({});
    expect(recordInput(["not", "a", "record"])).toEqual({});
    expect(recordInput("not-a-record")).toEqual({});
  });

  it("extracts primitive fields without coercion", () => {
    const record = {
      name: "hub",
      empty: "",
      count: 3,
      nan: Number.NaN,
      enabled: false,
      truthy: "true"
    };

    expect(stringField(record, "name")).toBe("hub");
    expect(stringField(record, "empty")).toBeUndefined();
    expect(stringField(record, "count")).toBeUndefined();
    expect(numberField(record, "count")).toBe(3);
    expect(numberField(record, "nan")).toBeUndefined();
    expect(numberField(record, "name")).toBeUndefined();
    expect(booleanField(record, "enabled")).toBe(false);
    expect(booleanField(record, "truthy")).toBeUndefined();
  });

  it("requires string and number fields with tool-qualified errors", () => {
    expect(requireStringField({ id: "resource-1" }, "id", "hub_write")).toBe("resource-1");
    expect(requireNumberField({ limit: 5 }, "limit", "hub_write")).toBe(5);

    expect(() => requireStringField({ id: "" }, "id", "hub_write")).toThrow(/hub_write requires id\./);
    expect(() => requireNumberField({ limit: Number.POSITIVE_INFINITY }, "limit", "hub_write")).toThrow(
      /hub_write requires limit\./
    );
  });

  it("picks the first present string among aliases", () => {
    expect(requireOneStringField({ body: "", question: "continue?" }, ["body", "question"], "hub_ask")).toBe(
      "continue?"
    );
    expect(() => requireOneStringField({}, ["body", "question"], "hub_ask")).toThrow(
      /hub_ask requires one of body, question\./
    );
  });

  it("validates positive integer fields", () => {
    expect(positiveIntegerField({}, "limit", "hub_search")).toBeUndefined();
    expect(positiveIntegerField({ limit: Number.NaN }, "limit", "hub_search")).toBeUndefined();
    expect(positiveIntegerField({ limit: 1 }, "limit", "hub_search")).toBe(1);

    for (const value of [0, -1, 1.5]) {
      expect(() => positiveIntegerField({ limit: value }, "limit", "hub_search")).toThrow(
        /hub_search limit must be a positive integer\./
      );
    }
  });

  it("validates array and object shaped fields", () => {
    expect(stringArrayField({}, "tags")).toBeUndefined();
    expect(stringArrayField({ tags: ["a", "b"] }, "tags")).toEqual(["a", "b"]);
    expect(recordField({ metadata: { a: 1 } }, "metadata", "hub_write")).toEqual({ a: 1 });
    expect(optionalRecordField({}, "metadata")).toBeUndefined();
    expect(optionalRecordField({ metadata: { a: 1 } }, "metadata")).toEqual({ a: 1 });
    expect(stringRecordField({ env: { API_KEY: "vault://credential/key" } }, "env")).toEqual({
      API_KEY: "vault://credential/key"
    });
    expect(recordArrayField({ items: [{ id: "a" }, { id: "b" }] }, "items")).toEqual([{ id: "a" }, { id: "b" }]);

    expect(() => stringArrayField({ tags: ["a", 1] }, "tags")).toThrow(/tags must be an array of strings\./);
    expect(() => recordField({ metadata: [] }, "metadata", "hub_write")).toThrow(
      /hub_write requires metadata to be an object\./
    );
    expect(() => optionalRecordField({ metadata: [] }, "metadata")).toThrow(/metadata must be an object\./);
    expect(() => stringRecordField({ env: { API_KEY: "" } }, "env")).toThrow(
      /env\.API_KEY must be a non-empty string\./
    );
    expect(() => recordArrayField({ items: [{ id: "a" }, []] }, "items")).toThrow(
      /items must be an array of objects\./
    );
  });

  it("validates integration providers, risks, surfaces, statuses, and generic enums", () => {
    expect(integrationProviderField({}, "provider", "composio")).toBe("composio");
    expect(integrationProviderField({ provider: "mcp" }, "provider", "composio")).toBe("mcp");
    expect(riskLevelField({ risk: "destructive" }, "risk")).toBe("destructive");
    expect(requireRiskLevelField({ risk: "write" }, "risk", "hub_invoke_tool")).toBe("write");
    expect(agentSurfaceField({}, "surface", "codex")).toBe("codex");
    expect(agentSurfaceField({ surface: "chatgpt-desktop" }, "surface", "codex")).toBe("chatgpt-desktop");
    expect(agentSurfaceArrayField({ surfaces: ["codex", "claude-code"] }, "surfaces")).toEqual([
      "codex",
      "claude-code"
    ]);
    expect(requiredEnumField({ status: "open" }, "status", "hub_status", ["open", "closed"] as const)).toBe(
      "open"
    );
    expect(enumField({ mode: "manual" }, "mode", ["auto", "manual"] as const, "auto")).toBe("manual");
    expect(enumField({}, "mode", ["auto", "manual"] as const, "auto")).toBe("auto");
    expect(receiptStatusField({ status: "executed" }, "status", "hub_receipt")).toBe("executed");

    expect(() => integrationProviderField({ provider: "oauth" }, "provider", "composio")).toThrow(
      /provider must be one of composio, mcp, native, manual\./
    );
    expect(() => riskLevelField({ risk: "network" }, "risk")).toThrow(
      /risk must be one of read, write, external, destructive\./
    );
    expect(() => requireRiskLevelField({}, "risk", "hub_invoke_tool")).toThrow(
      /hub_invoke_tool requires risk\./
    );
    expect(() => agentSurfaceField({ surface: "browser" }, "surface", "codex")).toThrow(
      /surface must be one of .*codex.*claude-managed-agent\./
    );
    expect(() => agentSurfaceArrayField({ surfaces: ["codex", "browser"] }, "surfaces")).toThrow(
      /surfaces must be one of .*codex.*claude-managed-agent\./
    );
    expect(() => requiredEnumField({ status: "paused" }, "status", "hub_status", ["open", "closed"] as const)).toThrow(
      /status must be one of open, closed\./
    );
    expect(() => enumField({ mode: "paused" }, "mode", ["auto", "manual"] as const, "auto")).toThrow(
      /mode must be one of: auto, manual\./
    );
    expect(() => receiptStatusField({ status: "done" }, "status", "hub_receipt")).toThrow(
      /hub_receipt requires status to be one of planned, blocked, executed, failed\./
    );
  });

  it("validates versioned resource kind and operation fields", () => {
    expect(resourceVersionOperationField({}, "operation")).toBe("update");
    expect(resourceVersionOperationField({ operation: "archive" }, "operation")).toBe("archive");
    expect(resourceKindField({ resourceKind: "memory" }, "resourceKind", "hub_resource")).toBe("memory");

    expect(() => resourceVersionOperationField({ operation: "publish" }, "operation")).toThrow(
      /operation must be one of: create, update, deprecate, archive, restore, delete\./
    );
    expect(() => resourceKindField({ resourceKind: "receipt" }, "resourceKind", "hub_resource")).toThrow(
      /resourceKind must be a supported versioned resource kind\./
    );
    expect(() => resourceKindField({}, "resourceKind", "hub_resource")).toThrow(
      /hub_resource requires resourceKind\./
    );
  });
});
