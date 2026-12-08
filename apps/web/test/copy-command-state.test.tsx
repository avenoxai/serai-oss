import type { ReactElement } from "react";
import { Check } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Node component/lifecycle harness. Execute the real InstallCta dropdown callbacks
// and CopyCommand handler; only React's hook scheduler and clipboard/toasts are faked.
// This does not claim mounted-browser or operating-system clipboard coverage.
const hooks = vi.hoisted(() => ({
  cursor: 0,
  slots: [] as unknown[],
  effects: [] as Array<{ index: number; run: () => void | (() => void); deps: unknown[]; layout?: boolean }>,
  changed: false
}));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), pending: [] as Array<() => boolean> }));
vi.mock("@/components/ui-bits/lazy-toast", () => ({
  showSuccessToast: (message: string, options: unknown, ownsToast: () => boolean) => {
    toasts.pending.push(ownsToast);
    if (options === undefined) toasts.success(message);
    else toasts.success(message, options);
  },
  showErrorToast: (message: string, options: unknown, ownsToast: () => boolean) => {
    toasts.pending.push(ownsToast);
    toasts.error(message, options);
  }
}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState(initial: unknown) {
      const index = hooks.cursor++;
      const slots = hooks.slots;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [slots[index], (next: unknown) => {
        const value = typeof next === "function" ? (next as (previous: unknown) => unknown)(slots[index]) : next;
        if (!Object.is(value, slots[index])) hooks.changed = true;
        slots[index] = value;
      }];
    },
    useRef(initial: unknown) {
      const index = hooks.cursor++;
      return hooks.slots[index] ??= { current: initial };
    },
    useEffect(run: () => void | (() => void), deps: unknown[]) {
      const index = hooks.cursor++;
      const previous = hooks.slots[index] as { deps: unknown[]; cleanup?: () => void } | undefined;
      if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        hooks.effects.push({ index, run, deps });
      }
    },
    useLayoutEffect(run: () => void | (() => void), deps: unknown[]) {
      const index = hooks.cursor++;
      const previous = hooks.slots[index] as { deps: unknown[]; cleanup?: () => void } | undefined;
      if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        hooks.effects.push({ index, run, deps, layout: true });
      }
    }
  };
});

import { InstallCta } from "../components/landing/install-cta";
import { CopyCommand, type CopyCommandProps } from "../components/ui-bits/copy-command";

type Element = ReactElement<Record<string, unknown>>;
function descendants(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(descendants);
  if (!value || typeof value !== "object" || !("props" in value)) return [];
  const element = value as Element;
  return [element, ...descendants(element.props.children), ...descendants(element.props.leading)];
}
function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(text).join("");
  if (value && typeof value === "object" && "props" in value) return text((value as Element).props.children);
  return "";
}
function call(element: Element) {
  return (element.type as (props: Record<string, unknown>) => ReactElement)(element.props);
}
function named(elements: Element[], name: string) {
  return elements.find((element) => typeof element.type === "function" && element.type.name === name)!;
}
const instances = new Map<string, unknown[]>();
function renderInstance(name: string, render: () => ReactElement, passiveEffects = true): Element[] {
  hooks.slots = instances.get(name) ?? [];
  instances.set(name, hooks.slots);
  let tree: ReactElement;
  do {
    hooks.cursor = 0;
    hooks.changed = false;
    tree = render();
    for (const effect of hooks.effects.splice(0)) {
      if (!passiveEffects && !effect.layout) {
        hooks.effects.push(effect);
        continue;
      }
      const { index, run, deps } = effect;
      (hooks.slots[index] as { cleanup?: () => void } | undefined)?.cleanup?.();
      hooks.slots[index] = { deps, cleanup: run() };
    }
  } while (hooks.changed);
  return descendants(tree);
}
function unmountCopy() {
  for (const slot of instances.get("copy") ?? []) (slot as { cleanup?: () => void } | undefined)?.cleanup?.();
}
function landing(compact = false) {
  const parent = renderInstance("landing", () => InstallCta({ compact }));
  const terminal = descendants(call(named(parent, "TerminalMode")));
  const copy = terminal.find((element) => element.type === CopyCommand)!;
  const dropdown = descendants(call(named(terminal, "ChannelDropdown")));
  return {
    button: renderInstance("copy", () => CopyCommand(copy.props as unknown as CopyCommandProps))
      .find((element) => element.props["aria-label"] === "Copy command")!,
    select(surface: string) {
      const option = dropdown.find((element) => typeof element.props.onSelect === "function" && text(element.props.children).startsWith(surface))!;
      (option.props.onSelect as () => void)();
      landing(compact);
    }
  };
}
function direct(props: CopyCommandProps, passiveEffects = true) {
  return renderInstance("copy", () => CopyCommand(props), passiveEffects).find((element) => element.type === "button")!;
}
function copied(button: Element) { return descendants(button).some((element) => element.type === Check); }
function click(button: Element) { return (button.props.onClick as () => Promise<void>)(); }
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
let requests: ReturnType<typeof deferred>[];
let writeText: ReturnType<typeof vi.fn>;
beforeEach(() => {
  instances.clear();
  hooks.effects = [];
  hooks.slots = [];
  requests = [];
  toasts.success.mockClear();
  toasts.error.mockClear();
  toasts.pending = [];
  vi.useFakeTimers();
  writeText = vi.fn((_command: string) => {
    const request = deferred();
    requests.push(request);
    return request.promise;
  });
  vi.stubGlobal("navigator", { clipboard: { writeText } });
});
afterEach(() => {
  unmountCopy();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("copy feedback at the commit boundary", () => {
  it.each(["success", "failure"])("retires a previous command's %s before passive effects", async (outcome) => {
    const pending = click(direct({ command: "old command" }));
    direct({ command: "new command" }, false);
    if (outcome === "success") requests[0]!.resolve();
    else requests[0]!.reject(new Error("Old clipboard failure"));
    await pending;
    expect(toasts.success).not.toHaveBeenCalled();
    expect(toasts.error).not.toHaveBeenCalled();
    expect(copied(direct({ command: "new command" }))).toBe(false);
  });
});

describe.each([false, true])("landing copy feedback (compact=%s)", (compact) => {
  it("copies the exact displayed command and reports success only when its write resolves", async () => {
    const pending = click(landing(compact).button);
    expect(writeText).toHaveBeenCalledWith("hub connect --surfaces codex");
    expect(copied(landing(compact).button)).toBe(false);
    expect(toasts.success).not.toHaveBeenCalled();
    requests[0]!.resolve();
    await pending;
    expect(copied(landing(compact).button)).toBe(true);
    expect(toasts.success).toHaveBeenCalledWith("Connect command copied");
    await vi.advanceTimersByTimeAsync(1400);
    expect(copied(landing(compact).button)).toBe(false);
  });

  it("does not mark a newly selected surface command as already copied", async () => {
    const pending = click(landing(compact).button);
    requests[0]!.resolve();
    await pending;
    expect(copied(landing(compact).button)).toBe(true);
    landing(compact).select("hermes");
    expect(text(landing(compact).button)).toContain("hub connect --surfaces hermes");
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(copied(landing(compact).button)).toBe(false);
  });

  it("ignores an older surface's success after the selected command changes", async () => {
    const pending = click(landing(compact).button);
    landing(compact).select("hermes");
    requests[0]!.resolve();
    await pending;
    expect(copied(landing(compact).button)).toBe(false);
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("ignores an older surface's rejection after the new surface has been copied", async () => {
    const older = click(landing(compact).button);
    landing(compact).select("hermes");
    const newer = click(landing(compact).button);
    expect(writeText).toHaveBeenLastCalledWith("hub connect --surfaces hermes");
    requests[1]!.resolve();
    await newer;
    requests[0]!.reject(new Error("Old fixture clipboard denial"));
    await older;
    expect(copied(landing(compact).button)).toBe(true);
    expect(toasts.error).not.toHaveBeenCalled();
    expect(toasts.success).toHaveBeenCalledTimes(1);
  });

  it("does not revive an old request when the visitor switches away and back", async () => {
    const pending = click(landing(compact).button);
    landing(compact).select("hermes");
    landing(compact).select("codex");
    requests[0]!.resolve();
    await pending;
    expect(copied(landing(compact).button)).toBe(false);
    expect(toasts.success).not.toHaveBeenCalled();
  });
});

describe("copy feedback attempts and cleanup", () => {
  it.each(["command change", "unmount", "newer attempt"])('retires lazy toast ownership after a %s', async (transition) => {
    const first = click(direct({ command: "old command" }));
    requests[0]!.resolve();
    await first;
    const ownsFirstToast = toasts.pending[0]!;
    expect(ownsFirstToast()).toBe(true);

    if (transition === "command change") direct({ command: "new command" });
    else if (transition === "unmount") unmountCopy();
    else void click(direct({ command: "old command" }));

    expect(ownsFirstToast()).toBe(false);
  });
  it("clears the previous success while a same-command retry is pending and after it fails", async () => {
    const first = click(landing().button);
    requests[0]!.resolve();
    await first;
    const retry = click(landing().button);
    expect(copied(landing().button)).toBe(false);
    requests[1]!.reject(new Error("Fixture clipboard denial"));
    await retry;
    expect(copied(landing().button)).toBe(false);
    expect(toasts.error).toHaveBeenCalledOnce();
  });

  it("keeps the latest success for its own feedback interval", async () => {
    const first = click(landing().button);
    requests[0]!.resolve();
    await first;
    await vi.advanceTimersByTimeAsync(1000);
    const second = click(landing().button);
    requests[1]!.resolve();
    await second;
    await vi.advanceTimersByTimeAsync(400);
    expect(copied(landing().button)).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(copied(landing().button)).toBe(false);
  });

  it("ignores a superseded success after a newer copy fails", async () => {
    const first = click(landing().button);
    const second = click(landing().button);
    requests[1]!.reject(new Error("Fixture clipboard denial"));
    await second;
    requests[0]!.resolve();
    await first;
    expect(copied(landing().button)).toBe(false);
    expect(toasts.success).not.toHaveBeenCalled();
    expect(toasts.error).toHaveBeenCalledOnce();
  });

  it("does not report a pending result after unmount", async () => {
    const pending = click(landing().button);
    unmountCopy();
    requests[0]!.resolve();
    await pending;
    expect(toasts.success).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears a successful copy's timer on unmount", async () => {
    const pending = click(landing().button);
    requests[0]!.resolve();
    await pending;
    expect(vi.getTimerCount()).toBe(1);
    unmountCopy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports unavailable clipboard access without a success", async () => {
    vi.stubGlobal("navigator", {});
    await click(landing().button);
    expect(copied(landing().button)).toBe(false);
    expect(toasts.success).not.toHaveBeenCalled();
    expect(toasts.error).toHaveBeenCalledWith("Could not copy", { description: "Clipboard access was blocked." });
  });

  it.each([false, true])("preserves the entire prompt in prompt mode (compact=%s)", async (compact) => {
    const command = "Fixture prompt\n  Keep indentation, café and symbols: <>&\n";
    const props: CopyCommandProps = { command, mode: "prompt", compact };
    const pending = click(direct(props));
    expect(writeText).toHaveBeenCalledWith(command);
    requests[0]!.resolve();
    await pending;
    expect(copied(direct(props))).toBe(true);
    expect(text(direct(props))).toContain("Copied");
  });
});
