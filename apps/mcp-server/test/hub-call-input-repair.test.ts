import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  HUB_CALL_UNSUPPORTED_FIELD_TOOLS,
  actionableHubCallFieldErrors,
  actionableHubCallUnsupportedFields,
  actionableHubCallValidationErrors,
  safeMcpFieldPath,
  zodAcceptedValues,
  zodBoundPhrase
} from "../src/hub-call-input-repair.js";
import type { DeferredToolEntry } from "../src/tool-loader.js";

// Direct unit coverage for the hub_call input-repair leaf (A-MCP-SERVER-CONTEXT-LEAVES).
// Before the split these helpers were only reachable end-to-end through dispatch
// (hub-call.test.ts); the messages pinned here are the agent-visible repair contract.

function onlyIssue(schema: z.ZodTypeAny, value: unknown): z.ZodIssue {
  const result = schema.safeParse(value);
  if (result.success || result.error.issues.length !== 1) throw new Error("expected exactly one issue");
  return result.error.issues[0]!;
}

function zodError(schema: z.ZodTypeAny, value: unknown): z.ZodError {
  const result = schema.safeParse(value);
  if (result.success) throw new Error("expected a rejection");
  return result.error;
}

function entry(inputSchema: z.ZodRawShape): DeferredToolEntry {
  return { inputSchema } as DeferredToolEntry;
}

describe("safeMcpFieldPath", () => {
  it("never echoes secret-shaped labels even without a schema", () => {
    const secret = ["sk", "FAKE_TEST_TOKEN_field_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    expect(safeMcpFieldPath([secret])).toBe("$input");
  });

  it("keeps schema properties and indices while replacing record keys, including local refs and unions", () => {
    const schema = {
      type: "object", properties: { rows: { type: "array", items: { $ref: "#/definitions/row" } } },
      definitions: { row: { anyOf: [{ type: "object", properties: {
        observedAt: { type: "string" }, dims: { type: "object", additionalProperties: { type: "string" } }
      } }, { type: "null" }] } }
    };
    expect(safeMcpFieldPath(["rows", 0, "dims", "privateCustomerLabel"], schema)).toBe("rows.0.dims.*");
    expect(safeMcpFieldPath(["rows", 0, "observedAt"], schema)).toBe("rows.0.observedAt");
    expect(safeMcpFieldPath(["rows", 0, "unknownChild"], schema)).toBe("rows.0.*");
  });

  it.each([
    [["budget", "maxItems"], "budget.maxItems"],
    [["items", 0, "id"], "items.0.id"],
    [[], "$input"],
    [["has space"], "$input"],
    [["quote\"d"], "$input"],
    [[Symbol("hidden")], "$input"]
  ] as const)("renders %j as %s", (path, expected) => {
    expect(safeMcpFieldPath([...path])).toBe(expected);
  });
});

describe("zodBoundPhrase", () => {
  it.each([
    ["inclusive minimum (string)", z.string().min(2), "x", "at least 2 characters"],
    ["exclusive minimum (number)", z.number().gt(2), 2, "greater than 2"],
    ["inclusive maximum (array)", z.array(z.string()).max(1), ["a", "b"], "at most 1 items"],
    ["exclusive maximum (number)", z.number().lt(2), 2, "less than 2"],
    ["exact length (string)", z.string().length(2), "x", "exactly 2 characters"],
    ["inclusive minimum (number, no unit)", z.number().min(1), 0, "at least 1"]
  ] as const)("renders an %s", (_label, schema, value, expected) => {
    expect(zodBoundPhrase(onlyIssue(schema, value) as z.ZodTooSmallIssue | z.ZodTooBigIssue)).toBe(expected);
  });

  it("returns undefined for a date bound, which has no plain reading", () => {
    const issue = onlyIssue(z.date().min(new Date("2020-01-01")), new Date("2019-01-01"));
    expect(zodBoundPhrase(issue as z.ZodTooSmallIssue)).toBeUndefined();
  });
});

describe("zodAcceptedValues", () => {
  it("lists every accepted value when there are at most 24", () => {
    const issue = onlyIssue(z.enum(["helped", "neutral", "misled", "stale"]), "nope");
    expect(zodAcceptedValues(issue as z.ZodInvalidEnumValueIssue)).toBe("helped, neutral, misled, stale");
  });

  it("truncates the listing at 24 values and marks the rest with an ellipsis", () => {
    const values = Array.from({ length: 25 }, (_, index) => `v${index}`) as [string, string, ...string[]];
    const issue = onlyIssue(z.enum(values), "nope") as z.ZodInvalidEnumValueIssue;
    const expected = `${values.slice(0, 24).join(", ")}, ...`;
    expect(zodAcceptedValues(issue)).toBe(expected);
  });

  it("names a literal's single accepted value", () => {
    const issue = onlyIssue(z.literal("sync"), "plan") as z.ZodInvalidLiteralIssue;
    expect(zodAcceptedValues(issue)).toBe("sync");
  });
});

describe("actionableHubCallFieldErrors", () => {
  it("separates a missing required field from a wrong type", () => {
    const schema = z.object({ content: z.string(), limit: z.number() });
    expect(actionableHubCallFieldErrors("hub_intake", zodError(schema, { limit: "ten" }), { limit: "ten" })).toEqual([
      { field: "content", code: "required", message: 'Field "content" is required for hub_intake.' },
      { field: "limit", code: "invalid_type", message: 'Field "limit" has the wrong type for hub_intake.' }
    ]);
  });

  it("names the accepted values of an enum but never echoes the rejected value", () => {
    const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const [error] = actionableHubCallFieldErrors(
      "hub_skill_rate",
      zodError(z.object({ rating: z.enum(["helped", "misled"]) }), { rating: secret }),
      { rating: secret }
    );
    expect(error).toEqual({
      field: "rating",
      code: "invalid_value",
      message: 'Field "rating" has an unsupported value for hub_skill_rate; expected one of: helped, misled.'
    });
    expect(JSON.stringify(error)).not.toContain(secret);
  });

  it("explains budget.perSourceSoftCap as a fraction, echoing the numeric value", () => {
    const schema = z.object({ budget: z.object({ perSourceSoftCap: z.number().gt(0).max(1) }) });
    const input = { budget: { perSourceSoftCap: 5 } };
    expect(actionableHubCallFieldErrors("hub_get_context", zodError(schema, input), input)).toEqual([{
      field: "budget.perSourceSoftCap",
      code: "invalid_bound",
      message: 'Field "budget.perSourceSoftCap" received 5; expected a fraction greater than 0 and at most 1 of budget.maxItems, not an item count.'
    }]);
  });

  it("echoes a numeric out-of-bounds value with the published bound", () => {
    const input = { limit: 50 };
    const [error] = actionableHubCallFieldErrors("hub_list_receipts", zodError(z.object({ limit: z.number().max(10) }), input), input);
    expect(error?.message).toBe('Field "limit" is outside the accepted bounds for hub_list_receipts: expected at most 10, received 50.');
  });

  it.each([
    ["string", z.object({ text: z.string().max(2) }), (secret: string) => ({ text: secret }), "at most 2 characters"],
    ["array", z.object({ text: z.array(z.string()).max(1) }), (secret: string) => ({ text: [secret, secret] }), "at most 1 items"]
  ] as const)("never echoes a too-long %s value (caller content)", (_kind, schema, makeInput, bound) => {
    const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const input = makeInput(secret);
    const [error] = actionableHubCallFieldErrors("hub_intake", zodError(schema, input), input);
    expect(error?.message).toBe(`Field "text" is outside the accepted bounds for hub_intake: expected ${bound}.`);
    expect(JSON.stringify(error)).not.toContain(secret);
  });

  it("falls back to a schema pointer for an issue with no specific repair", () => {
    const input = { email: "not-an-email" };
    expect(actionableHubCallFieldErrors("hub_invite", zodError(z.object({ email: z.string().email() }), input), input)).toEqual([{
      field: "email",
      code: "invalid_field",
      message: 'Field "email" is invalid for hub_invite; load the tool schema for its contract.'
    }]);
  });
});

describe("actionableHubCallValidationErrors", () => {
  it("rejects unknown fields only on the alias-bearing intake and migrated public-operation tools when input parsed", () => {
    expect([...HUB_CALL_UNSUPPORTED_FIELD_TOOLS].sort()).toEqual([
      "hub_dataset_create", "hub_dataset_describe", "hub_dataset_ingest", "hub_dataset_list",
      "hub_dataset_query", "hub_dataset_update", "hub_dataset_void_ingest", "hub_intake",
      "hub_operation_brief", "hub_operation_create", "hub_operation_cycle_abandon", "hub_operation_cycle_close",
      "hub_operation_cycle_open", "hub_operation_link_dataset", "hub_operation_list", "hub_operation_set_status",
      "hub_operation_update", "hub_report_tool_issue", "hub_scratchpad_write"
    ]);
    expect(actionableHubCallValidationErrors("hub_intake", { content: "ok", body: "dup" }, entry({ content: z.string() }), true)).toEqual([{
      field: "body",
      code: "unsupported_field",
      message: 'Field "body" does not supply "content" for hub_intake.',
      suggestion: 'Rename "body" to "content".'
    }]);
  });

  it("leaves unknown fields alone on other tools when the input parsed", () => {
    expect(actionableHubCallValidationErrors("hub_list_receipts", { limit: 5, extra: true }, entry({ limit: z.number() }), true)).toEqual([]);
  });

  it("names safe typo fields alongside schema errors", () => {
    const error = zodError(z.object({ limit: z.number() }), { limit: "x", extra: true });
    expect(actionableHubCallValidationErrors("hub_list_receipts", { limit: "x", extra: true }, entry({ limit: z.number() }), true, error)).toEqual([
      { field: "limit", code: "invalid_type", message: 'Field "limit" has the wrong type for hub_list_receipts.' },
      { field: "extra", code: "unsupported_field", message: 'Field "extra" is not supported by hub_list_receipts.' }
    ]);
  });

  it("skips server scope keys, which are stripped server-side rather than rejected", () => {
    const fields = actionableHubCallValidationErrors(
      "hub_intake",
      { content: "ok", workspaceId: "ws_x", actorId: "agent_x", hubToken: "ignored" },
      entry({ content: z.string() }),
      true
    );
    expect(fields).toEqual([]);
  });

  it("deduplicates repeated field/code pairs, keeping the first message", () => {
    // Two unsafe raw keys both render as "$input" with code unsupported_field.
    const fields = actionableHubCallValidationErrors(
      "hub_scratchpad_write",
      { body: "ok", "bad key": 1, "also bad": 2 },
      entry({ body: z.string() }),
      true
    );
    expect(fields).toEqual([{
      field: "$input",
      code: "unsupported_field",
      message: "The request includes an unsupported field for hub_scratchpad_write."
    }]);
  });

  it("prevents unhandled TypeError when checking unsupported fields for tools without inputSchema", () => {
    const error = new z.ZodError([]);
    error.issues.push({
      code: z.ZodIssueCode.invalid_type,
      expected: "string",
      received: "object",
      path: ["field"],
      message: "cyclic or unexpected error"
    });

    const entryWithoutSchema = { options: {} } as unknown as DeferredToolEntry;

    expect(() => {
      actionableHubCallValidationErrors("test_tool", { badField: 1 }, entryWithoutSchema, false, error);
    }).not.toThrow();
  });

  it("prevents unhandled TypeError when entry is undefined in unsupported and validation errors", () => {
    expect(actionableHubCallUnsupportedFields("test_tool", { badField: 1 }, undefined as any, false)).toEqual([]);
    expect(actionableHubCallValidationErrors("test_tool", { badField: 1 }, undefined as any, false)).toEqual([]);
  });

  it("enforces strict schema validation for SERVER_SCOPE_KEYS when stripServerScope is false", () => {
    const strictEntry = entry({ content: z.string() });
    // When stripServerScope is false, passing workspaceId to a tool that doesn't accept it is an unsupported field
    const errorsWithoutStrip = actionableHubCallUnsupportedFields(
      "hub_intake",
      { content: "ok", workspaceId: "ws_x" },
      strictEntry,
      false
    );
    expect(errorsWithoutStrip).toHaveLength(1);
    expect(errorsWithoutStrip[0]?.code).toBe("unsupported_field");
    expect(errorsWithoutStrip[0]?.field).toBe("workspaceId");

    // When stripServerScope is true, server scope keys are silently ignored because server strips them
    const errorsWithStrip = actionableHubCallUnsupportedFields(
      "hub_intake",
      { content: "ok", workspaceId: "ws_x" },
      strictEntry,
      true
    );
    expect(errorsWithStrip).toEqual([]);
  });
});
