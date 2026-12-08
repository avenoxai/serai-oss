import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

type JsonObject = Record<string, unknown>;
type CdpEventHandler = (params: JsonObject) => void;
const DEFAULT_CDP_COMMAND_TIMEOUT_MS = 30_000;
/**
 * Bound for the pre-command setup path (WebSocket open + `/json/new` tab
 * creation). Direct callers/tests fall back to this; the benchmark threads its
 * own launch `timeoutMs` through `createPage` so a wedged endpoint fails within
 * the benchmark budget instead of hanging before the per-command send() timer.
 */
const DEFAULT_CDP_CONNECT_TIMEOUT_MS = 30_000;
const TARGET_CLOSE_TIMEOUT_MS = 2_000;

export type CdpNetworkRequestWillBeSent = {
  requestId: string;
  timestamp: number;
  wallTime?: number;
  type?: string;
  request: { url: string; method: string; headers?: JsonObject };
};

export type CdpNetworkResponseReceived = {
  requestId: string;
  timestamp: number;
  type?: string;
  response: {
    url: string;
    status: number;
    mimeType?: string;
    encodedDataLength?: number;
    timing?: JsonObject;
    headers?: JsonObject;
  };
};

export type CdpNetworkLoadingFinished = {
  requestId: string;
  timestamp: number;
  encodedDataLength?: number;
};

export type CdpNetworkLoadingFailed = {
  requestId: string;
  timestamp: number;
  errorText?: string;
  canceled?: boolean;
};

export type CdpRuntimeConsoleAPICalled = {
  type?: string;
  args?: Array<{ type?: string; value?: unknown; description?: string }>;
};

export type CdpRuntimeExceptionThrown = {
  exceptionDetails?: {
    text?: string;
    url?: string;
    lineNumber?: number;
    columnNumber?: number;
    exception?: { value?: unknown; description?: string };
  };
};

function dataToString(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  return String(data);
}

export class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<number, {
    resolve: (value: JsonObject) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly handlers = new Map<string, Set<CdpEventHandler>>();

  private constructor(
    private readonly socket: WebSocket,
    private readonly target?: { port: number; targetId: string }
  ) {}

  static async connect(
    webSocketDebuggerUrl: string,
    target?: { port: number; targetId: string },
    timeoutMs = DEFAULT_CDP_CONNECT_TIMEOUT_MS
  ): Promise<CdpClient> {
    const socket = new WebSocket(webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        socket.removeEventListener("open", onOpen);
        socket.removeEventListener("error", onError);
      };
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error(`Could not connect to Chrome DevTools at ${webSocketDebuggerUrl}`));
      };
      // A socket that neither opens nor errors (a wedged endpoint) would hang
      // this Promise forever without an explicit timer — the per-command send()
      // timeout never gets a chance to apply because no command is ever sent.
      const timer = setTimeout(() => {
        cleanup();
        try {
          socket.close();
        } catch {
          // Best-effort — we are already failing the connect.
        }
        reject(new Error(`Timed out connecting to Chrome DevTools at ${webSocketDebuggerUrl} after ${timeoutMs}ms.`));
      }, timeoutMs);
      socket.addEventListener("open", onOpen);
      socket.addEventListener("error", onError);
    });
    const client = new CdpClient(socket, target);
    socket.addEventListener("message", (event) => client.handleMessage(event.data));
    socket.addEventListener("close", () => client.rejectAll(new Error("Chrome DevTools socket closed.")));
    return client;
  }

  on(method: string, handler: CdpEventHandler): () => void {
    const set = this.handlers.get(method) ?? new Set<CdpEventHandler>();
    set.add(handler);
    this.handlers.set(method, set);
    return () => {
      set.delete(handler);
      if (set.size === 0) this.handlers.delete(method);
    };
  }

  waitForEvent(method: string, timeoutMs: number): Promise<JsonObject> {
    return new Promise<JsonObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out waiting for CDP event ${method}.`));
      }, timeoutMs);
      const off = this.on(method, (params) => {
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });
  }

  async send<T extends JsonObject = JsonObject>(
    method: string,
    params?: JsonObject,
    timeoutMs = DEFAULT_CDP_COMMAND_TIMEOUT_MS
  ): Promise<T> {
    const id = this.nextId;
    this.nextId += 1;
    const payload = JSON.stringify({ id, method, ...(params ? { params } : {}) });
    const promise = new Promise<JsonObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for CDP command ${method} after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    try {
      this.socket.send(payload);
    } catch (error) {
      const pending = this.pending.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
      }
      throw error;
    }
    return (await promise) as T;
  }

  async close(): Promise<void> {
    this.socket.close();
    if (!this.target) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TARGET_CLOSE_TIMEOUT_MS);
    try {
      await fetch(`http://127.0.0.1:${this.target.port}/json/close/${encodeURIComponent(this.target.targetId)}`, {
        signal: controller.signal
      });
    } catch {
      // Target cleanup is best-effort; Chrome shutdown will reap leftovers.
    } finally {
      clearTimeout(timer);
    }
  }

  private handleMessage(raw: unknown): void {
    const message = JSON.parse(dataToString(raw)) as {
      id?: number;
      method?: string;
      params?: JsonObject;
      result?: JsonObject;
      error?: { message?: string };
    };
    if (typeof message.id === "number") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new Error(message.error.message ?? "Chrome DevTools command failed."));
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }
    if (!message.method) return;
    for (const handler of this.handlers.get(message.method) ?? []) {
      handler(message.params ?? {});
    }
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

export interface ChromeInstance {
  port: number;
  userDataDir: string;
  process: ChildProcessWithoutNullStreams;
  createPage(timeoutMs?: number): Promise<CdpClient>;
  close(): void;
}

async function waitForJson<T>(url: string, timeoutMs: number): Promise<T> {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return (await response.json()) as T;
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  throw new Error(`Timed out waiting for Chrome endpoint ${url}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

export async function createTab(
  port: number,
  timeoutMs = DEFAULT_CDP_CONNECT_TIMEOUT_MS
): Promise<{ targetId: string; webSocketDebuggerUrl: string }> {
  const url = `http://127.0.0.1:${port}/json/new?${encodeURIComponent("about:blank")}`;
  // A wedged `/json/new` (or a socket that hangs mid-body) has no built-in
  // bound: without an AbortController the benchmark stalls here indefinitely.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method: "PUT", signal: controller.signal });
    if (!response.ok) throw new Error(`Chrome tab creation failed: HTTP ${response.status}`);
    const body = (await response.json()) as { id?: string; webSocketDebuggerUrl?: string };
    if (!body.webSocketDebuggerUrl) throw new Error("Chrome tab creation response did not include webSocketDebuggerUrl.");
    if (!body.id) throw new Error("Chrome tab creation response did not include a target id.");
    return { targetId: body.id, webSocketDebuggerUrl: body.webSocketDebuggerUrl };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`Chrome tab creation timed out after ${timeoutMs}ms.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function cleanupChromeLaunch(child: ChildProcessWithoutNullStreams, userDataDir: string): void {
  child.kill("SIGTERM");
  try {
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Chrome can hold profile files briefly after SIGTERM; this cleanup is best-effort.
  }
}

async function waitForChromeReady(child: ChildProcessWithoutNullStreams, url: string, timeoutMs: number): Promise<void> {
  let cleanup = () => undefined;
  const earlyExit = new Promise<never>((_resolve, reject) => {
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`Chrome exited before DevTools endpoint was ready (code ${code ?? "null"}, signal ${signal ?? "null"}).`));
    };
    cleanup = () => {
      child.off("error", onError);
      child.off("exit", onExit);
    };
    child.once("error", onError);
    child.once("exit", onExit);
  });
  try {
    await Promise.race([
      waitForJson<{ Browser: string }>(url, timeoutMs),
      earlyExit
    ]);
  } finally {
    cleanup();
  }
}

function chromeArgs(input: {
  port: number;
  userDataDir: string;
  headless: boolean;
  viewport: { width: number; height: number };
}): string[] {
  return [
    input.headless ? "--headless=new" : "",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-extensions",
    "--disable-dev-shm-usage",
    "--hide-scrollbars",
    "--host-resolver-rules=MAP app.localhost 127.0.0.1",
    `--remote-debugging-port=${input.port}`,
    `--user-data-dir=${input.userDataDir}`,
    `--window-size=${input.viewport.width},${input.viewport.height}`,
    "about:blank"
  ].filter(Boolean);
}

export async function launchChrome(input: {
  browserPath: string;
  port: number;
  headless: boolean;
  viewport: { width: number; height: number };
  timeoutMs: number;
}): Promise<ChromeInstance> {
  const userDataDir = mkdtempSync(join(tmpdir(), "serai-frontend-bench-chrome-"));
  const child = spawn(input.browserPath, chromeArgs({
    port: input.port,
    userDataDir,
    headless: input.headless,
    viewport: input.viewport
  }), { stdio: "pipe" });
  child.on("exit", (code, signal) => {
    if (code !== null && code !== 0 && signal === null) {
      // The caller observes failures through the readiness probe. Keep this handler
      // attached so Node does not treat the child as unobserved.
    }
  });
  try {
    await waitForChromeReady(child, `http://127.0.0.1:${input.port}/json/version`, input.timeoutMs);
  } catch (error) {
    cleanupChromeLaunch(child, userDataDir);
    throw error;
  }
  return {
    port: input.port,
    userDataDir,
    process: child,
    async createPage(timeoutMs: number = input.timeoutMs) {
      const tab = await createTab(input.port, timeoutMs);
      return await CdpClient.connect(tab.webSocketDebuggerUrl, { port: input.port, targetId: tab.targetId }, timeoutMs);
    },
    close() {
      cleanupChromeLaunch(child, userDataDir);
    }
  };
}
