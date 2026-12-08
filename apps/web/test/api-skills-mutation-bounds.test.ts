import type { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { POST as postCuration } from "../app/api/skills/curation/route";
import { POST as postDismiss } from "../app/api/skills/dismiss/route";
import { POST as postImprovementDecision } from "../app/api/skills/improvements/[id]/decision/route";
import { POST as postReviews } from "../app/api/skills/reviews/route";

function request(path: string, body: string | undefined): NextRequest {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body
  }) as NextRequest;
}

const mutationRoutes = [
  { label: "curation", path: "/api/skills/curation", post: postCuration },
  { label: "dismiss", path: "/api/skills/dismiss", post: postDismiss },
  {
    label: "improvement-decision",
    path: "/api/skills/improvements/improve_1/decision",
    post: (req: NextRequest) => postImprovementDecision(req, { params: Promise.resolve({ id: "improve_1" }) })
  },
  { label: "reviews", path: "/api/skills/reviews", post: postReviews }
];

describe("/api/skills mutation route bounded body handling", () => {
  it.each(mutationRoutes)("$label returns 400 invalid_json for malformed JSON", async ({ path, post }) => {
    const response = await post(request(path, "{not valid json"));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_json" });
  });

  it.each(mutationRoutes)("$label returns 413 for payloads larger than 64 KB", async ({ path, post }) => {
    const response = await post(request(path, JSON.stringify({ padding: "x".repeat(70 * 1024) })));
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ error: "payload_too_large" });
  });

  it("dismiss returns a clean 400 for an empty body instead of throwing", async () => {
    const response = await postDismiss(request("/api/skills/dismiss", ""));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      kind: "error",
      message: "recommendationId and reason are required."
    });
  });
});

describe("/api/skills/reviews toolCallCount", () => {
  it.each([-1, 2.5, "-3", "1.5"])("refuses toolCallCount %s with a 400 instead of reading it as session volume", async (toolCallCount) => {
    const response = await postReviews(request("/api/skills/reviews", JSON.stringify({ toolCallCount })));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      kind: "error",
      message: "toolCallCount must be a non-negative integer."
    });
  });

  // Whole non-negative counts, including numeric strings, still reach the evaluator unchanged.
  // 40 clears any tool-sequence threshold (at least 3, default 8); 0 can never fire it.
  it.each([
    [0, false],
    [40, true],
    ["40", true]
  ])("still records a review for toolCallCount %j", async (toolCallCount, fires) => {
    const response = await postReviews(request("/api/skills/reviews", JSON.stringify({ toolCallCount })));
    expect(response.status).toBe(201);
    const body = await response.json();
    const signals = body.result.evaluation.decision.signals as Array<{ kind: string; description: string }>;
    const sequence = signals.find((signal) => signal.kind === "tool-sequence");
    if (fires) expect(sequence?.description).toContain("Observed 40 tool calls");
    else expect(sequence).toBeUndefined();
  });
});
