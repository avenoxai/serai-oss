import { beforeEach, describe, expect, it, vi } from "vitest";

// C-WEB-first-load-js: click-time toasts go through components/ui-bits/lazy-toast.ts, which
// dynamic-imports sonner (the same module instance the lazily mounted Toaster renders) instead
// of shipping it in a route's first-load JS. Each helper must forward the caller's message and
// options to the matching sonner call unchanged.
const { toast, sonnerLoad } = vi.hoisted(() => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  return {
    toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
    sonnerLoad: { pending, release }
  };
});
vi.mock("sonner", async () => {
  await sonnerLoad.pending;
  return { toast };
});

import { showErrorToast, showSuccessToast, showToast } from "../components/ui-bits/lazy-toast";

beforeEach(() => {
  toast.mockClear();
  toast.success.mockClear();
  toast.error.mockClear();
});

describe("lazy-toast", () => {
  it("rechecks ownership after the lazy toast module finishes loading", async () => {
    let owned = true;
    const ownsToast = vi.fn(() => owned);
    const emission = showSuccessToast("Retired while loading", undefined, ownsToast);
    owned = false;
    sonnerLoad.release();
    await emission;
    expect(ownsToast).toHaveBeenCalledOnce();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("forwards a success toast with its description", async () => {
    await showSuccessToast("Project created", { description: "Stable id 12345678…" });
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Project created", { description: "Stable id 12345678…" });
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it("forwards an error toast with its description", async () => {
    await showErrorToast("Network error", { description: "Could not reach the hub." });
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Network error", { description: "Could not reach the hub." });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("forwards a message-only error toast without inventing options", async () => {
    await showErrorToast("Project name is required.");
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Project name is required.", undefined);
  });

  it("forwards a neutral toast to the base toast call", async () => {
    await showToast("Copied");
    expect(toast).toHaveBeenCalledExactlyOnceWith("Copied", undefined);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ["success", showSuccessToast, toast.success],
    ["error", showErrorToast, toast.error],
    ["neutral", showToast, toast]
  ] as const)("suppresses a retired %s toast after lazy loading", async (_kind, show, emit) => {
    const ownsToast = vi.fn(() => false);
    await show("Retired feedback", undefined, ownsToast);
    expect(ownsToast).toHaveBeenCalledOnce();
    expect(emit).not.toHaveBeenCalled();
  });
});
