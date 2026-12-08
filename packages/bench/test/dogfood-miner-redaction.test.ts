import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

type MinerModule = {
  makeCandidate: (signal: Record<string, unknown>) => Record<string, unknown>;
  markdownFor: (candidate: Record<string, unknown>) => string;
  publicCandidate: (candidate: Record<string, unknown>) => Record<string, unknown>;
  redactCandidateText: (value: unknown) => string;
};

async function loadMiner(): Promise<MinerModule> {
  const url = pathToFileURL(resolve(process.cwd(), "../../scripts/bench-mine-dogfood.mjs")).href;
  return await import(url) as MinerModule;
}

const FAKE_OPENAI_KEY = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
const FAKE_BEARER = "FAKE_TEST_BEARER_xxxxxxxxxxxxxxxxxxxxx";
const FAKE_BASIC = "RkFLRV9URVNUX0NSRURFTlRJQUw=";
const FAKE_SLACK_SUFFIX = "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

describe("dogfood miner secret boundary", () => {
  it("redacts secret-shaped values without erasing the actionable failure", async () => {
    const { redactCandidateText } = await loadMiner();
    const input = [
      "Context bootstrap failed after reading the operator note.",
      `OPENAI_API_KEY=${FAKE_OPENAI_KEY}`,
      `Authorization: Bearer ${FAKE_BEARER}`,
      "Retry session-start after restoring the credential reference."
    ].join(" ");

    const redacted = redactCandidateText(input);

    expect(redacted).toContain("Context bootstrap failed");
    expect(redacted).toContain("Retry session-start");
    expect(redacted).toContain("<redacted:secret>");
    expect(redacted).not.toContain(FAKE_OPENAI_KEY);
    expect(redacted).not.toContain(FAKE_BEARER);
  });

  it.each(["xoxa", "xoxb", "xoxc", "xoxd", "xoxe", "xoxp", "xoxr", "xoxs"])(
    "redacts the fail-closed Slack %s credential family",
    async (prefix) => {
      const { redactCandidateText } = await loadMiner();
      const token = `${prefix}-${FAKE_SLACK_SUFFIX}`;
      const redacted = redactCandidateText(`Slack credential ${token} failed.`);

      expect(redacted).not.toContain(token);
      expect(redacted).toContain("<redacted:secret>");
    }
  );

  it.each([
    { scheme: "Bearer", credential: FAKE_BEARER },
    { scheme: "Basic", credential: FAKE_BASIC }
  ])("redacts an Authorization: $scheme header", async ({ scheme, credential }) => {
    const { redactCandidateText } = await loadMiner();
    const redacted = redactCandidateText(`Request failed with Authorization: ${scheme} ${credential}`);

    expect(redacted).not.toContain(credential);
    expect(redacted).toContain(`Authorization: ${scheme} <redacted:secret>`);
  });

  it.each([
    { label: "OpenAI assignment", observedFailure: `Tool routing failed with SERVICE_TOKEN=${FAKE_OPENAI_KEY}`, secret: FAKE_OPENAI_KEY },
    { label: "Slack session", observedFailure: `Slack session xoxc-${FAKE_SLACK_SUFFIX} failed`, secret: `xoxc-${FAKE_SLACK_SUFFIX}` },
    { label: "Bearer authorization", observedFailure: `Request failed with Authorization: Bearer ${FAKE_BEARER}`, secret: FAKE_BEARER },
    { label: "Basic authorization", observedFailure: `Request failed with Authorization: Basic ${FAKE_BASIC}`, secret: FAKE_BASIC }
  ])("keeps a $label secret out of generated JSON and Markdown briefs", async ({ observedFailure, secret }) => {
    const { makeCandidate, markdownFor, publicCandidate } = await loadMiner();
    const candidate = publicCandidate(makeCandidate({
      sourceKind: "scratchpad",
      sourceRef: "scratchpad_notes:5e1a0050-0000-4000-8000-000000000050",
      observedFailure,
      sourceDetail: "Verify the governed retry after restoring the credential reference.",
      kind: "bug",
      createdAt: "2026-07-11T00:00:00.000Z"
    }));

    const json = JSON.stringify(candidate);
    const markdown = markdownFor(candidate);
    for (const artifact of [json, markdown]) {
      expect(artifact).not.toContain(secret);
      expect(artifact).toContain("<redacted:secret>");
    }
  });
});
