import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Exercise the actual form callbacks and rendered states without a browser or real auth.
// Same state-slot approach as delegation-answer-override.test.ts.
const harness = vi.hoisted(() => ({
  cursor: 0,
  slots: [] as unknown[],
  load: vi.fn(),
  oauth: vi.fn(),
  otp: vi.fn()
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = harness.cursor++;
    if (!(index in harness.slots)) harness.slots[index] = initial;
    return [harness.slots[index], (value: unknown) => { harness.slots[index] = value; }];
  }
}));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams("next=/agents") }));
vi.mock("../components/auth/load-supabase", () => ({ loadBrowserSupabaseClient: harness.load }));

type Element = ReactElement<{
  children?: ReactNode;
  disabled?: boolean;
  role?: string;
  onClick?: () => void;
  onSubmit?: (event: { preventDefault: () => void }) => Promise<void>;
  onChange?: (event: { target: { value: string } }) => void;
}>;
let LoginForm: typeof import("../components/auth/login-form").LoginForm;
function render(): Element {
  harness.cursor = 0;
  return LoginForm();
}
function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children)];
}
function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (isValidElement(node)) return text((node as Element).props.children);
  return typeof node === "string" ? node : "";
}
function button(label: string, view = render()): Element {
  return elements(view).find((item) => item.type === "button" && text(item) === label)!;
}
function controls(view = render()): Element[] {
  return elements(view).filter((item) => item.type === "button" || item.type === "input");
}
function alert(): string | undefined {
  const element = elements(render()).find((item) => item.props.role === "alert");
  return element && text(element);
}
async function submit(method: "oauth" | "email") {
  if (method === "oauth") button("Continue with Google").props.onClick!();
  else await elements(render()).find((item) => item.type === "form")!.props.onSubmit!({ preventDefault: vi.fn() });
  // OAuth intentionally returns void from onClick; flush its loader and auth awaits.
  await Promise.resolve();
  await Promise.resolve();
}
const outage = "Sign-in isn't available right now. Please try again in a moment.";

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  harness.cursor = 0;
  harness.slots = [];
  vi.stubEnv("NEXT_PUBLIC_AUTH_PROVIDERS", "google,github");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
  vi.stubGlobal("window", { location: { origin: "https://app.example.test" } });
  harness.oauth.mockResolvedValue({ error: null });
  harness.otp.mockResolvedValue({ error: null });
  harness.load.mockResolvedValue({ auth: { signInWithOAuth: harness.oauth, signInWithOtp: harness.otp } });
  ({ LoginForm } = await import("../components/auth/login-form"));
  elements(render()).find((item) => item.type === "input")!.props.onChange!({ target: { value: "person@example.test" } });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe.each(["oauth", "email"] as const)("login %s failure recovery", (method) => {
  it.each(["throw", "reject"])("recovers from an auth client %s and permits retry", async (failure) => {
    const auth = method === "oauth" ? harness.oauth : harness.otp;
    if (failure === "throw") auth.mockImplementationOnce(() => { throw new Error("auth storage unavailable"); });
    else auth.mockRejectedValueOnce(new Error("auth request rejected"));
    await submit(method);
    expect(alert()).toBe(outage);
    expect(controls().every((item) => item.props.disabled === false)).toBe(true);
    expect(text(render())).not.toContain("Check your inbox");
    await submit(method);
    expect(auth).toHaveBeenCalledTimes(2);
    expect(alert()).toBeUndefined();
    if (method === "email") expect(text(render())).toContain("Check your inbox");
    else expect(controls().every((item) => item.props.disabled === true)).toBe(true);
  });

  it("recovers when constructing the callback throws before the auth call", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    vi.stubGlobal("window", { get location() { throw new Error("location inaccessible"); } });
    await submit(method);
    expect(alert()).toBe(outage);
    expect(controls().every((item) => item.props.disabled === false)).toBe(true);
    expect(harness.oauth).not.toHaveBeenCalled();
    expect(harness.otp).not.toHaveBeenCalled();
  });

  it.each(["load rejection", "unconfigured", "returned error"])("retains recovery for %s", async (failure) => {
    const auth = method === "oauth" ? harness.oauth : harness.otp;
    if (failure === "load rejection") harness.load.mockRejectedValueOnce(new Error("chunk missing"));
    else if (failure === "unconfigured") harness.load.mockResolvedValueOnce(null);
    else auth.mockResolvedValueOnce({ error: { message: "Request rate limit exceeded" } });
    await submit(method);
    expect(alert()).toBe(failure === "returned error" ? "Request rate limit exceeded" : outage);
    expect(controls().every((item) => item.props.disabled === false)).toBe(true);
  });

  it("disables all methods while the auth request is unresolved", async () => {
    let resolve!: (result: { error: null }) => void;
    const auth = method === "oauth" ? harness.oauth : harness.otp;
    auth.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const pending = submit(method);
    await Promise.resolve();
    expect(controls().every((item) => item.props.disabled === true)).toBe(true);
    resolve({ error: null });
    await pending;
    expect(alert()).toBeUndefined();
    if (method === "oauth") {
      expect(controls().every((item) => item.props.disabled === true)).toBe(true);
      expect(text(render())).not.toContain("Check your inbox");
    } else {
      expect(text(render())).toContain("We sent a sign-in link to person@example.test");
      button("Use a different email").props.onClick!();
      expect(controls().every((item) => item.props.disabled === false)).toBe(true);
      expect(text(render())).not.toContain("Check your inbox");
    }
    expect(auth).toHaveBeenCalledWith(method === "oauth" ? {
      provider: "google", options: { redirectTo: "https://app.example.test/auth/callback?next=%2Fagents" }
    } : {
      email: "person@example.test", options: { emailRedirectTo: "https://app.example.test/auth/callback?next=%2Fagents", shouldCreateUser: true }
    });
  });
});
