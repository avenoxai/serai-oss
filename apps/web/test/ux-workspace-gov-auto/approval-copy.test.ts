import { describe, expect, it } from "vitest";
import { APPROVAL_QUEUE_EXPLAINER } from "../../app/app/approvals/approval-copy.js";

describe("approval queue operating-mode copy", () => {
  it("describes policy-resolved gates without promising fixed risk behavior", () => {
    expect(APPROVAL_QUEUE_EXPLAINER).toMatch(/current policy/i);
    expect(APPROVAL_QUEUE_EXPLAINER).toMatch(/operating mode/i);
    expect(APPROVAL_QUEUE_EXPLAINER).not.toMatch(/every (write|external|destructive)/i);
    expect(APPROVAL_QUEUE_EXPLAINER).not.toMatch(/read calls bypass/i);
  });
});
