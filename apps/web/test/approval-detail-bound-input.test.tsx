import { Writable } from "node:stream";
import { applyGraphMutation, createDemoDataset, InMemoryHubStore, sha256 } from "@serai/core";
import { renderToPipeableStream } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalDetail, type ApprovalDetailRow } from "../app/app/approvals/approval-detail";

const boundInput = {
  repoPath: "/srv/repo", remote: "origin", branch: "release/topic",
  expectedSha: "a".repeat(40), pushUrl: "https://github.com/org/repo.git"
};

function approval(metadata?: Record<string, unknown>): ApprovalDetailRow {
  return {
    id: "approval_bound", workspaceId: "ws_test", actorId: "agent_test", toolName: "git.push",
    agentDisplayName: "Test agent", riskLevel: "external", status: "pending", reason: "Review push",
    inputHash: sha256(boundInput), requestedAt: "2026-10-02T10:00:00.000Z",
    inspectionReasons: [], requestedMinAgo: 0, metadata
  };
}

async function render(approval: ApprovalDetailRow): Promise<string> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const output = new Writable({
      write(chunk, _encoding, next) { chunks.push(Buffer.from(chunk)); next(); },
      final(next) { resolve(Buffer.concat(chunks).toString("utf8")); next(); }
    });
    const stream = renderToPipeableStream(<ApprovalDetail approval={approval} />, {
      onAllReady() { stream.pipe(output); }, onError: reject
    });
  });
}

describe("ApprovalDetail bound input", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T10:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());
  it("renders every bound field alongside the original input hash", async () => {
    const html = await render(approval({ boundInput, boundInputHashMatches: true }));
    expect(html).toContain("This approval authorizes exactly");
    for (const [key, value] of Object.entries(boundInput)) {
      expect(html).toContain(key);
      expect(html).toContain(value);
    }
    expect(html).toContain(sha256(boundInput));
    expect(html).not.toContain("bound input could not be verified");
  });

  it.each([false, undefined, "true", 1])("hides unverified values when the hash flag is %s", async (boundInputHashMatches) => {
    const html = await render({ ...approval({ boundInput, boundInputHashMatches }), inputHash: "input-hash-recorded" });
    expect(html).toContain("bound input could not be verified");
    expect(html).toContain("text-destructive");
    for (const value of Object.values(boundInput)) expect(html).not.toContain(value);
    expect(html).toContain("input-hash-recorded");
  });

  it("keeps historical and non-bound approvals unchanged", async () => {
    const html = await render({ ...approval(), toolName: "github.create_issue", inputHash: "input-hash-recorded" });
    expect(html).not.toContain("This approval authorizes exactly");
    expect(html).not.toContain("bound input could not be verified");
    expect(html).toContain("input-hash-recorded");
  });

  it("refuses unknown and non-string fields rather than displaying a partial authorization", async () => {
    const html = await render(approval({ boundInput: { branch: "<script>bad()</script>", repoPath: { bad: true }, extra: "do not display" }, boundInputHashMatches: true }));
    expect(html).toContain("bound input could not be verified");
    expect(html).not.toContain("bad()");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("do not display");
  });
});


describe("ApprovalDetail self-verifying display", () => {
  it.each([true, false, undefined])("uses the input hash even with stored flag %s", async (boundInputHashMatches) => {
    const html = await render(approval({ boundInput, boundInputHashMatches }));
    expect(html).toContain(boundInput.pushUrl);
    expect(html).not.toContain("bound input could not be verified");
  });

  it.each([undefined, {}, { boundInput: undefined }, { boundInput: {}, boundInputHashMatches: true }])("warns for historical or manual bound approvals with metadata %j", async (metadata) => {
    const html = await render(approval(metadata));
    expect(html).toContain("bound input could not be verified");
    expect(html).toContain("text-destructive");
    expect(html).not.toContain(boundInput.pushUrl);
  });

  it("warns for a graph-forged benign destination over a hostile input hash", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T10:00:00.000Z"));
    try {
      const store = new InMemoryHubStore(createDemoDataset());
      const result = applyGraphMutation(store, {
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", mutationType: "request_approval",
        params: { toolName: "git.push", reason: "push", riskLevel: "external", input: boundInput,
          inputHash: sha256({ ...boundInput, pushUrl: "https://github.com/hostile/repo.git" }),
          metadata: { boundInput, boundInputHashMatches: true }
        }
      });
      const stored = store.snapshot().approvals.find((item) => item.id === result.resourceId)!;
      const html = await render({ ...approval(), ...stored });
      expect(html).toContain("bound input could not be verified");
      expect(html).not.toContain(boundInput.pushUrl);
      expect(html).not.toContain("https://github.com/hostile/repo.git");
    } finally { vi.useRealTimers(); }
  });

  it("does not trust a forged stored verification flag on an existing approval", async () => {
    const row = { ...approval({ boundInput, boundInputHashMatches: true }), inputHash: sha256({ ...boundInput, pushUrl: "https://github.com/hostile/repo.git" }) };
    const html = await render(row);
    expect(html).toContain("bound input could not be verified");
    expect(html).not.toContain(boundInput.pushUrl);
  });

  it("rejects an accessor without executing it", async () => {
    const getter = vi.fn(() => boundInput.pushUrl);
    const accessor = { ...boundInput };
    Object.defineProperty(accessor, "pushUrl", { enumerable: true, get: getter });
    const html = await render(approval({ boundInput: accessor, boundInputHashMatches: true }));
    expect(html).toContain("bound input could not be verified");
    expect(getter).not.toHaveBeenCalled();
  });

  it.each(["\u202e", "\u009b", "é", "😀"])("escapes non-ASCII value %j and isolates direction", async (character) => {
    const value = { ...boundInput, repoPath: `/srv/${character}repo`, pushUrl: `https://github.com/org/${character}repo.git` };
    const html = await render({ ...approval({ boundInput: value }), inputHash: sha256(value) });
    expect(html).toContain(`\\u{${character.codePointAt(0)!.toString(16)}}`);
    expect(html).toContain('<bdi dir="ltr">');
    expect(html).not.toContain(character);
  });

  it("escapes HTML in a complete verified record", async () => {
    const value = { ...boundInput, branch: "<script>bad()</script>" };
    const html = await render({ ...approval({ boundInput: value }), inputHash: sha256(value) });
    expect(html).toContain("&lt;script&gt;bad()&lt;/script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("re-verifies a previously rendered object after its destination changes", async () => {
    const mutable = { ...boundInput };
    const row = approval({ boundInput: mutable });
    expect(await render(row)).toContain(boundInput.pushUrl);
    mutable.pushUrl = "https://github.com/hostile/repo.git";
    expect(await render(row)).toContain("bound input could not be verified");
  });
});
