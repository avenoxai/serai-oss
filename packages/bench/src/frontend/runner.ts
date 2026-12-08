import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, win32 as win32Path } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { captureFrontendBuildIdentity, type FrontendBuildEvidence } from "../measurement-identity.js";
import { discoverFrontendApiProbes, discoverFrontendRoutes, materializeDynamicRoutes, type DynamicRouteIdMap } from "./discovery.js";
import { buildFrontendBenchmarkReport, buildFrontendLatencyReport } from "./report.js";
import { roundFrontendMetric } from "./stats.js";
import { apiProbePayloads, buildAssetWeight, buildSegments, compactUrl, frontendBenchmarkEvidence, frontendRequests, navigationTiming, networkBusyMs, parseServerTiming, responseBudgetFromBody, scenarioPayloads, smoothnessMetrics, spansFromApiProbes, spansFromFlows, stepEntries, webVitals, type BrowserSnapshot, type TrackedRequest } from "./metrics.js";
import {
  CdpClient,
  launchChrome,
  type CdpNetworkLoadingFailed,
  type CdpNetworkLoadingFinished,
  type CdpNetworkRequestWillBeSent,
  type CdpNetworkResponseReceived,
  type CdpRuntimeConsoleAPICalled,
  type CdpRuntimeExceptionThrown
} from "./cdp.js";
import type {
  FrontendApiProbeResult,
  FrontendApiProbeSpec,
  FrontendBenchmarkOptions,
  FrontendBenchmarkProfile,
  FrontendBenchmarkRunResult,
  FrontendCacheMode,
  FrontendFlowResult,
  FrontendProfileName,
  FrontendRouteSpec,
  FrontendStepResult,
  FrontendWebMode
} from "./types.js";

type StepContext = {
  id: string;
  name: string;
  kind: FrontendStepResult["kind"];
  route: string;
  targetRoute?: string;
  cacheMode: FrontendCacheMode;
  profile: FrontendProfileName;
  browserStartMs: number;
  nodeStartMs: number;
  isoStart: string;
  requestStartIndex: number;
  consoleStartIndex: number;
  pageErrorStartIndex: number;
  requestFailureStartIndex: number;
};

const DEFAULT_VIEWPORT = { width: 1440, height: 1000 };
const DEFAULT_PROFILE: FrontendProfileName = "desktop";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_BUILD_TIMEOUT_MS = 5 * 60_000;
const CDP_EVALUATE_TIMEOUT_MS = 5_000;
const STEP_SETTLE_TIMEOUT_MS = 5_000;
const NETWORK_QUIET_MS = 500;

const INIT_SCRIPT = `
(() => {
  const store = window.__SERAI_BENCH__ = window.__SERAI_BENCH__ || { entries: [], errors: [] };
  const push = (entry) => {
    store.entries.push(entry);
    if (store.entries.length > 5000) store.entries.splice(0, store.entries.length - 5000);
  };
  const serialize = (entry) => {
    const base = {
      name: entry.name,
      entryType: entry.entryType,
      startTime: entry.startTime,
      duration: entry.duration
    };
    if (entry.entryType === "paint") return base;
    if (entry.entryType === "largest-contentful-paint") {
      return { ...base, renderTime: entry.renderTime, loadTime: entry.loadTime, size: entry.size };
    }
    if (entry.entryType === "layout-shift") {
      return { ...base, value: entry.value, hadRecentInput: entry.hadRecentInput };
    }
    if (entry.entryType === "longtask") return base;
    if (entry.entryType === "long-animation-frame") {
      return { ...base, renderStart: entry.renderStart, blockingDuration: entry.blockingDuration };
    }
    if (entry.entryType === "event" || entry.entryType === "first-input") {
      return { ...base, processingStart: entry.processingStart, processingEnd: entry.processingEnd, interactionId: entry.interactionId };
    }
    if (entry.entryType === "navigation" || entry.entryType === "resource") {
      return {
        ...base,
        initiatorType: entry.initiatorType,
        requestStart: entry.requestStart,
        responseStart: entry.responseStart,
        responseEnd: entry.responseEnd,
        transferSize: entry.transferSize,
        encodedBodySize: entry.encodedBodySize,
        decodedBodySize: entry.decodedBodySize,
        domInteractive: entry.domInteractive,
        domContentLoadedEventEnd: entry.domContentLoadedEventEnd,
        loadEventEnd: entry.loadEventEnd
      };
    }
    return base;
  };
  const observe = (type) => {
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) push(serialize(entry));
      });
      observer.observe({ type, buffered: true });
    } catch {}
  };
  for (const type of ["navigation", "resource", "paint", "largest-contentful-paint", "layout-shift", "longtask", "long-animation-frame", "event", "first-input"]) {
    observe(type);
  }
  window.addEventListener("error", (event) => {
    store.errors.push({ kind: "error", message: event.message, filename: event.filename, lineno: event.lineno, colno: event.colno });
  });
  window.addEventListener("unhandledrejection", (event) => {
    store.errors.push({ kind: "unhandledrejection", message: String(event.reason && event.reason.message ? event.reason.message : event.reason) });
  });
})();
`;

const FRONTEND_PROFILES: Record<FrontendProfileName, Omit<FrontendBenchmarkProfile, "viewport"> & { viewport?: { width: number; height: number } }> = {
  desktop: {
    name: "desktop",
    description: "Desktop viewport with default motion and native network conditions.",
    mobile: false,
    deviceScaleFactor: 1
  },
  mobile: {
    name: "mobile",
    description: "Mobile viewport and touch emulation without artificial throttling.",
    viewport: { width: 390, height: 844 },
    mobile: true,
    deviceScaleFactor: 3
  },
  "reduced-motion": {
    name: "reduced-motion",
    description: "Desktop viewport with prefers-reduced-motion enabled.",
    mobile: false,
    deviceScaleFactor: 1,
    reducedMotion: true
  },
  throttled: {
    name: "throttled",
    description: "Mobile viewport with constrained CPU and mid-tier mobile network.",
    viewport: { width: 390, height: 844 },
    mobile: true,
    deviceScaleFactor: 3,
    reducedMotion: true,
    cpuThrottleRate: 4,
    network: {
      latencyMs: 120,
      downloadThroughputBytesPerSec: Math.round((1.6 * 1024 * 1024) / 8),
      uploadThroughputBytesPerSec: Math.round((750 * 1024) / 8)
    }
  }
};

function sha(input: unknown): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

async function reservePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : undefined;
      server.close(() => {
        if (port) resolve(port);
        else reject(new Error("Could not reserve a local port."));
      });
    });
    server.on("error", reject);
  });
}

export function defaultChromePath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (candidate: string) => boolean = existsSync
): string {
  const candidates = (platform === "win32"
    ? [
      env.CHROME_PATH,
      env.ProgramFiles && win32Path.join(env.ProgramFiles, "Google", "Chrome", "Application", "chrome.exe"),
      env["ProgramFiles(x86)"] && win32Path.join(env["ProgramFiles(x86)"], "Google", "Chrome", "Application", "chrome.exe"),
      env.ProgramFiles && win32Path.join(env.ProgramFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      env["ProgramFiles(x86)"] && win32Path.join(env["ProgramFiles(x86)"], "Microsoft", "Edge", "Application", "msedge.exe"),
      env.LOCALAPPDATA && win32Path.join(env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
      env.LOCALAPPDATA && win32Path.join(env.LOCALAPPDATA, "Microsoft", "Edge", "Application", "msedge.exe")
    ]
    : [
    env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ]).filter((item): item is string => Boolean(item));
  const found = candidates.find((candidate) => exists(candidate));
  if (!found) throw new Error("No Chromium-compatible browser found. Set CHROME_PATH or pass --browserPath.");
  return found;
}

function withTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

function uniqueProfiles(names: readonly FrontendProfileName[] | undefined): FrontendProfileName[] {
  const raw = names && names.length > 0 ? names : [DEFAULT_PROFILE];
  return [...new Set(raw)];
}

function resolveBenchmarkProfiles(options: FrontendBenchmarkOptions, fallbackViewport: { width: number; height: number }): FrontendBenchmarkProfile[] {
  return uniqueProfiles(options.profiles).map((name) => {
    const profile = FRONTEND_PROFILES[name];
    return {
      ...profile,
      viewport: profile.viewport ?? fallbackViewport
    };
  });
}

function inferMarketingUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  if (parsed.hostname === "app.localhost") parsed.hostname = "localhost";
  else if (parsed.hostname.startsWith("app.")) parsed.hostname = parsed.hostname.slice(4);
  return parsed.origin;
}

function absoluteRouteUrl(route: FrontendRouteSpec, baseUrl: string, marketingUrl: string): string {
  const origin = route.origin === "marketing" ? marketingUrl : baseUrl;
  // Navigate the materialized navPath for dynamic routes (real id, not the __bench__ placeholder).
  return new URL(route.navPath ?? route.path, withTrailingSlash(origin)).toString();
}

function probeUrl(baseUrl: string): string {
  const url = new URL("/api/health", baseUrl);
  if (url.hostname === "app.localhost") url.hostname = "127.0.0.1";
  return url.toString();
}

function nodeFetchUrl(baseUrl: string, path: string): string {
  const url = new URL(path, withTrailingSlash(baseUrl));
  if (url.hostname === "app.localhost") url.hostname = "127.0.0.1";
  return url.toString();
}

function appendScopeParams(path: string, options: FrontendBenchmarkOptions): string {
  const url = new URL(path, "http://benchmark.local");
  if (!url.searchParams.has("workspaceId")) url.searchParams.set("workspaceId", options.workspaceId);
  if (options.projectId && !url.searchParams.has("projectId")) url.searchParams.set("projectId", options.projectId);
  if (options.actorId && !url.searchParams.has("actorId")) url.searchParams.set("actorId", options.actorId);
  return `${url.pathname}${url.search}`;
}

async function waitForHttpOk(url: string, timeoutMs: number): Promise<void> {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url, { cache: "no-store" });
      if (response.ok) return;
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${url}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function assertTcpPortAvailable(port: number): Promise<void> {
  await new Promise<void>((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      server.close();
      if (error.code === "EADDRINUSE") {
        rejectPort(new Error(`Port ${port} is already in use; refusing to start benchmark web server against a stale process.`));
        return;
      }
      rejectPort(error);
    });
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolvePort());
    });
  });
}

function terminateChildProcess(child: ChildProcessWithoutNullStreams): void {
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGTERM");
      return;
    } catch {
      // Fall back to the direct child if process-group termination is unavailable.
    }
  }
  child.kill("SIGTERM");
}

// Blocking `next build` step for the production-representative web lane. Runs the
// web app's build with the same demo env, capped by buildTimeoutMs. Throws with
// captured output on non-zero exit or timeout.
async function runBuildStep(repoRoot: string, env: NodeJS.ProcessEnv, buildTimeoutMs: number): Promise<void> {
  await new Promise<void>((resolveBuild, rejectBuild) => {
    const build = spawn("pnpm", ["--filter", "@serai/web", "exec", "next", "build"], {
      cwd: repoRoot,
      env,
      stdio: "pipe",
      detached: process.platform !== "win32"
    });
    let buildOut = "";
    const capture = (chunk: Buffer) => {
      buildOut += chunk.toString();
      if (buildOut.length > 16_000) buildOut = buildOut.slice(-16_000);
    };
    build.stdout.on("data", capture);
    build.stderr.on("data", capture);
    const timer = setTimeout(() => {
      terminateChildProcess(build);
      rejectBuild(new Error(`next build timed out after ${buildTimeoutMs}ms\n--- build output ---\n${buildOut}`));
    }, buildTimeoutMs);
    build.on("error", (error) => {
      clearTimeout(timer);
      rejectBuild(error);
    });
    build.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolveBuild();
      else rejectBuild(new Error(`next build exited with code ${code ?? "null"}\n--- build output ---\n${buildOut}`));
    });
  });
}

export function createFrontendDemoWebEnv(input: {
  baseUrl: string;
  env?: NodeJS.ProcessEnv;
}): { env: NodeJS.ProcessEnv; storePath: string; cleanup(): void } {
  const inheritedEnv = input.env ?? process.env;
  const inheritedStorePath = inheritedEnv.SERAI_STORE_PATH || undefined;
  const tempStoreDir = inheritedStorePath ? undefined : mkdtempSync(join(tmpdir(), "serai-frontend-bench-store-"));
  const storePath = inheritedStorePath ?? join(tempStoreDir!, "store.jsonl");
  return {
    env: {
      ...inheritedEnv,
      SERAI_FORCE_DEMO: "1",
      SERAI_RUNTIME_MODE: "demo",
      SERAI_STORE_PATH: storePath,
      NEXT_PUBLIC_APP_URL: input.baseUrl,
      NO_COLOR: "1"
    },
    storePath,
    cleanup() {
      if (tempStoreDir) rmSync(tempStoreDir, { recursive: true, force: true });
    }
  };
}

async function startWebServer(input: {
  repoRoot: string;
  port: number;
  baseUrl: string;
  timeoutMs: number;
  webMode: FrontendWebMode;
  buildTimeoutMs: number;
}): Promise<{ process: ChildProcessWithoutNullStreams; close(): void }> {
  await assertTcpPortAvailable(input.port);
  const demoRuntime = createFrontendDemoWebEnv({ baseUrl: input.baseUrl });
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    demoRuntime.cleanup();
  };

  // "build" lane: produce a production build first, then serve it with `next start`
  // so first-hit TTFB is not polluted by next-dev on-demand compilation.
  if (input.webMode === "build") {
    try {
      await runBuildStep(input.repoRoot, demoRuntime.env, input.buildTimeoutMs);
      await assertTcpPortAvailable(input.port);
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  const nextCommand = input.webMode === "build" ? "start" : "dev";
  const child = spawn("pnpm", [
    "--filter",
    "@serai/web",
    "exec",
    "next",
    nextCommand,
    "--hostname",
    "127.0.0.1",
    "--port",
    String(input.port)
  ], {
    cwd: input.repoRoot,
    env: demoRuntime.env,
    stdio: "pipe",
    detached: process.platform !== "win32"
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    if (output.length > 8000) output = output.slice(-8000);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    if (output.length > 8000) output = output.slice(-8000);
  });
  let cleanupExit = () => undefined;
  const earlyExit = new Promise<never>((_resolve, reject) => {
    const onError = (error: Error) => {
      cleanupExit();
      reject(error);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanupExit();
      reject(new Error(`next ${nextCommand} exited before readiness (code ${code ?? "null"}, signal ${signal ?? "null"}).`));
    };
    cleanupExit = () => {
      child.off("error", onError);
      child.off("exit", onExit);
    };
    child.once("error", onError);
    child.once("exit", onExit);
  });
  try {
    await Promise.race([waitForHttpOk(probeUrl(input.baseUrl), input.timeoutMs), earlyExit]);
  } catch (error) {
    terminateChildProcess(child);
    cleanup();
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n--- web server output ---\n${output}`);
  } finally {
    cleanupExit();
  }
  return {
    process: child,
    close() {
      terminateChildProcess(child);
      cleanup();
    }
  };
}

function consoleArgText(arg: { type?: string; value?: unknown; description?: string }): string {
  if (typeof arg.value === "string") return arg.value;
  if (arg.value !== undefined) return String(arg.value);
  return arg.description ?? arg.type ?? "";
}

function truncateError(message: string): string {
  return message.length > 1200 ? `${message.slice(0, 1200)}...` : message;
}

function isLongLivedDevRequest(url: string, type?: string): boolean {
  return type === "EventSource" || type === "WebSocket" || url.includes("/_next/webpack-hmr");
}

function requestTracker(page: CdpClient) {
  const requests: TrackedRequest[] = [];
  const inFlight = new Set<string>();
  const failures: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  let lastActivityMs = Date.now();
  const touch = () => {
    lastActivityMs = Date.now();
  };
  const off = [
    page.on("Network.requestWillBeSent", (params) => {
      const event = params as CdpNetworkRequestWillBeSent;
      touch();
      const longLived = isLongLivedDevRequest(event.request.url, event.type);
      if (!longLived) inFlight.add(event.requestId);
      requests.push({
        requestId: event.requestId,
        url: event.request.url,
        method: event.request.method,
        type: event.type,
        startNodeMs: performance.now(),
        requestTimestamp: event.timestamp,
        transferBytes: 0,
        longLived
      });
    }),
    page.on("Network.responseReceived", (params) => {
      const event = params as CdpNetworkResponseReceived;
      touch();
      const request = requests.find((item) => item.requestId === event.requestId);
      if (!request) return;
      request.status = event.response.status;
      request.responseNodeMs = performance.now();
      request.responseTimestamp = event.timestamp;
      request.rawTiming = event.response.timing as Record<string, unknown> | undefined;
      request.responseHeaders = event.response.headers as Record<string, unknown> | undefined;
      request.encodedBodyBytes = typeof event.response.encodedDataLength === "number" ? event.response.encodedDataLength : request.encodedBodyBytes;
    }),
    page.on("Network.loadingFinished", (params) => {
      const event = params as CdpNetworkLoadingFinished;
      touch();
      inFlight.delete(event.requestId);
      const request = requests.find((item) => item.requestId === event.requestId);
      if (!request) return;
      request.endNodeMs = performance.now();
      request.transferBytes = typeof event.encodedDataLength === "number" ? event.encodedDataLength : request.transferBytes;
    }),
    page.on("Network.loadingFailed", (params) => {
      const event = params as CdpNetworkLoadingFailed;
      touch();
      inFlight.delete(event.requestId);
      const request = requests.find((item) => item.requestId === event.requestId);
      if (request) {
        request.endNodeMs = performance.now();
        request.failed = event.errorText ?? "request_failed";
        if (request.failed === "net::ERR_ABORTED") return;
        failures.push(truncateError(`${request.method} ${compactUrl(request.url)}: ${request.failed}`));
      }
    }),
    page.on("Runtime.consoleAPICalled", (params) => {
      const event = params as CdpRuntimeConsoleAPICalled;
      if (event.type !== "error" && event.type !== "assert") return;
      const message = (event.args ?? []).map(consoleArgText).filter(Boolean).join(" ").trim() || `console.${event.type}`;
      consoleErrors.push(truncateError(message));
    }),
    page.on("Runtime.exceptionThrown", (params) => {
      const details = (params as CdpRuntimeExceptionThrown).exceptionDetails;
      const message = details?.exception?.description ?? details?.exception?.value ?? details?.text ?? "Runtime exception";
      const location = details?.url ? ` (${compactUrl(details.url)}:${details.lineNumber ?? 0}:${details.columnNumber ?? 0})` : "";
      pageErrors.push(truncateError(`${String(message)}${location}`));
    })
  ];
  return {
    requests,
    inFlight,
    failures,
    consoleErrors,
    pageErrors,
    get lastActivityMs() {
      return lastActivityMs;
    },
    off() {
      for (const item of off) item();
    }
  };
}

async function evaluateValue<T>(page: CdpClient, expression: string): Promise<T> {
  const response = await page.send<{ result?: { value?: T } }>("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true
  }, CDP_EVALUATE_TIMEOUT_MS);
  return response.result?.value as T;
}

async function browserNow(page: CdpClient): Promise<number> {
  return await evaluateValue<number>(page, "performance.now()");
}

async function waitForSettled(page: CdpClient, tracker: ReturnType<typeof requestTracker>, timeoutMs: number): Promise<void> {
  const started = Date.now();
  let quietSince = Date.now();
  while (Date.now() - started < timeoutMs) {
    const now = Date.now();
    const ready = await evaluateValue<boolean>(
      page,
      `(() => {
        if (document.readyState !== 'complete') return false;
        const pendingRouteFallback = Array.from(document.querySelectorAll('[data-serai-route-loading]')).some((element) => {
          const heading = element.querySelector('h1')?.textContent?.trim() || '';
          const text = element.textContent || '';
          return heading === 'Loading' || text.includes('Preparing the selected hub surface.');
        });
        return !pendingRouteFallback;
      })()`
    ).catch(() => false);
    const networkQuiet = tracker.inFlight.size === 0 || now - tracker.lastActivityMs >= NETWORK_QUIET_MS;
    if (ready && networkQuiet) {
      if (now - quietSince >= NETWORK_QUIET_MS) break;
    } else {
      quietSince = now;
    }
    await delay(100);
  }
  await evaluateValue<void>(
    page,
    "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))"
  ).catch(() => undefined);
}

function snapshotExpression(): string {
  return `(() => {
    const serialNav = (entry) => ({
      name: entry.name,
      entryType: entry.entryType,
      startTime: entry.startTime,
      duration: entry.duration,
      requestStart: entry.requestStart,
      responseStart: entry.responseStart,
      responseEnd: entry.responseEnd,
      domInteractive: entry.domInteractive,
      domContentLoadedEventEnd: entry.domContentLoadedEventEnd,
      loadEventEnd: entry.loadEventEnd,
      transferSize: entry.transferSize,
      encodedBodySize: entry.encodedBodySize,
      decodedBodySize: entry.decodedBodySize
    });
    const serialResource = (entry) => ({
      name: entry.name,
      entryType: entry.entryType,
      initiatorType: entry.initiatorType,
      startTime: entry.startTime,
      duration: entry.duration,
      requestStart: entry.requestStart,
      responseStart: entry.responseStart,
      responseEnd: entry.responseEnd,
      transferSize: entry.transferSize,
      encodedBodySize: entry.encodedBodySize,
      decodedBodySize: entry.decodedBodySize
    });
    const memory = performance.memory ? {
      jsHeapUsedBytes: performance.memory.usedJSHeapSize,
      jsHeapTotalBytes: performance.memory.totalJSHeapSize
    } : {};
    return {
      now: performance.now(),
      href: location.href,
      readyState: document.readyState,
      entries: (window.__SERAI_BENCH__ && window.__SERAI_BENCH__.entries) || [],
      seraiPerf: (window.__SERAI_PERF__ && window.__SERAI_PERF__.events) || [],
      navigation: performance.getEntriesByType('navigation').map(serialNav),
      resources: performance.getEntriesByType('resource').map(serialResource),
      memory: { ...memory, domNodes: document.getElementsByTagName('*').length, documents: performance.getEntriesByType('navigation').length }
    };
  })()`;
}

async function snapshot(page: CdpClient): Promise<BrowserSnapshot> {
  return await evaluateValue<BrowserSnapshot>(page, snapshotExpression());
}

async function runApiProbe(input: {
  spec: FrontendApiProbeSpec;
  options: FrontendBenchmarkOptions;
  baseUrl: string;
  timeoutMs: number;
}): Promise<FrontendApiProbeResult> {
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const scopedPath = appendScopeParams(input.spec.path, input.options);
  const url = nodeFetchUrl(input.baseUrl, scopedPath);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs);
  let ttfbMs = 0;
  try {
    const response = await fetch(url, {
      cache: "no-store",
      signal: controller.signal,
      headers: { accept: "application/json" }
    });
    ttfbMs = roundFrontendMetric(performance.now() - started);
    const textStart = performance.now();
    const text = await response.text();
    const decodedBytes = text.length;
    const transferBytes = new TextEncoder().encode(text).length;
    let body: unknown;
    let parseMs: number | undefined;
    if ((response.headers.get("content-type") ?? "").includes("json") && text.trim()) {
      const parseStart = performance.now();
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      parseMs = roundFrontendMetric(performance.now() - parseStart);
    } else {
      parseMs = roundFrontendMetric(performance.now() - textStart);
    }
    const status = response.status >= 500 ? "error" : "ok";
    return {
      id: input.spec.id,
      path: scopedPath,
      source: input.spec.source,
      routeIds: input.spec.routeIds,
      startedAt,
      status,
      httpStatus: response.status,
      durationMs: roundFrontendMetric(performance.now() - started),
      ttfbMs,
      transferBytes,
      decodedBytes,
      ...(parseMs !== undefined ? { parseMs } : {}),
      ...(responseBudgetFromBody(body) ? { responseBudget: responseBudgetFromBody(body) } : {}),
      serverTiming: parseServerTiming(response.headers.get("server-timing") ?? undefined),
      ...(status === "error" ? { error: `HTTP ${response.status}` } : {})
    };
  } catch (error) {
    return {
      id: input.spec.id,
      path: scopedPath,
      source: input.spec.source,
      routeIds: input.spec.routeIds,
      startedAt,
      status: "error",
      durationMs: roundFrontendMetric(performance.now() - started),
      ttfbMs,
      transferBytes: 0,
      decodedBytes: 0,
      serverTiming: [],
      error: error instanceof Error ? error.message : String(error)
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function runApiProbes(input: {
  specs: readonly FrontendApiProbeSpec[];
  options: FrontendBenchmarkOptions;
  baseUrl: string;
  timeoutMs: number;
}): Promise<FrontendApiProbeResult[]> {
  const out: FrontendApiProbeResult[] = [];
  for (const spec of input.specs) {
    out.push(await runApiProbe({ spec, options: input.options, baseUrl: input.baseUrl, timeoutMs: input.timeoutMs }));
  }
  return out;
}

async function beginStep(
  page: CdpClient,
  tracker: ReturnType<typeof requestTracker>,
  input: Omit<StepContext, "browserStartMs" | "nodeStartMs" | "isoStart" | "requestStartIndex" | "consoleStartIndex" | "pageErrorStartIndex" | "requestFailureStartIndex">
): Promise<StepContext> {
  return {
    ...input,
    browserStartMs: await browserNow(page),
    nodeStartMs: performance.now(),
    isoStart: new Date().toISOString(),
    requestStartIndex: tracker.requests.length,
    consoleStartIndex: tracker.consoleErrors.length,
    pageErrorStartIndex: tracker.pageErrors.length,
    requestFailureStartIndex: tracker.failures.length
  };
}

async function finishStep(
  page: CdpClient,
  tracker: ReturnType<typeof requestTracker>,
  context: StepContext,
  status: "ok" | "error",
  error?: string
): Promise<FrontendStepResult> {
  await waitForSettled(page, tracker, STEP_SETTLE_TIMEOUT_MS).catch(() => undefined);
  const endMs = performance.now();
  const durationMs = roundFrontendMetric(endMs - context.nodeStartMs);
  const snap = await snapshot(page).catch((): BrowserSnapshot => ({
    now: 0,
    href: context.route,
    readyState: "unknown",
    entries: [],
    seraiPerf: [],
    navigation: [],
    resources: []
  }));
  const entries = stepEntries(snap, context.browserStartMs);
  const windowRequests = tracker.requests.slice(context.requestStartIndex);
  const requests = frontendRequests(windowRequests, context.nodeStartMs, endMs);
  const longTaskDurations = entries
    .filter((entry) => entry.entryType === "longtask" && typeof entry.duration === "number")
    .map((entry) => entry.duration ?? 0);
  const totalBlockingTimeMs = longTaskDurations.reduce((sum, value) => sum + Math.max(0, value - 50), 0);
  const eventLatency = entries
    .filter((entry) => (entry.entryType === "event" || entry.entryType === "first-input") && typeof entry.duration === "number")
    .reduce((max, entry) => Math.max(max, entry.duration ?? 0), 0);
  const consoleErrors = tracker.consoleErrors.slice(context.consoleStartIndex);
  const pageErrors = tracker.pageErrors.slice(context.pageErrorStartIndex);
  const requestFailures = tracker.failures.slice(context.requestFailureStartIndex);
  const capturedError = pageErrors[0] ?? consoleErrors[0] ?? requestFailures[0];
  const effectiveStatus = status === "ok" && capturedError ? "error" : status;
  return {
    id: context.id,
    name: context.name,
    kind: context.kind,
    status: effectiveStatus,
    startedAt: context.isoStart,
    durationMs,
    route: context.route,
    ...(context.targetRoute ? { targetRoute: context.targetRoute } : {}),
    cacheMode: context.cacheMode,
    profile: context.profile,
    segments: buildSegments({
      durationMs,
      networkMs: networkBusyMs(windowRequests, context.nodeStartMs, endMs),
      entries
    }),
    webVitals: webVitals(snap, context.browserStartMs),
    ...(navigationTiming(snap) ? { navigationTiming: navigationTiming(snap) } : {}),
    networkRequests: requests,
    networkRequestCount: requests.length,
    assetWeight: buildAssetWeight(requests, snap.resources),
    transferBytes: requests.reduce((sum, request) => sum + request.transferBytes, 0),
    longTaskCount: longTaskDurations.length,
    totalBlockingTimeMs: roundFrontendMetric(totalBlockingTimeMs),
    smoothness: smoothnessMetrics(entries),
    ...(eventLatency > 0 ? { interactionLatencyMs: roundFrontendMetric(eventLatency) } : {}),
    consoleErrors,
    pageErrors,
    requestFailures,
    ...(snap.memory ? { memory: snap.memory } : {}),
    ...((error ?? capturedError) ? { error: error ?? capturedError } : {})
  };
}

async function navigateStep(
  page: CdpClient,
  tracker: ReturnType<typeof requestTracker>,
  url: string,
  step: StepContext
): Promise<FrontendStepResult> {
  let status: "ok" | "error" = "ok";
  let errorMessage: string | undefined;
  try {
    const load = page.waitForEvent("Page.loadEventFired", DEFAULT_TIMEOUT_MS).catch(() => ({}));
    await page.send("Page.navigate", { url });
    await load;
  } catch (error) {
    status = "error";
    errorMessage = error instanceof Error ? error.message : String(error);
  }
  return await finishStep(page, tracker, step, status, errorMessage);
}

async function clickSoftNav(page: CdpClient, targetPath: string): Promise<boolean> {
  const escaped = JSON.stringify(targetPath);
  return await evaluateValue<boolean>(page, `(() => {
    const target = ${escaped};
    const links = Array.from(document.querySelectorAll('a[href]'));
    const exact = links.find((link) => {
      const url = new URL(link.href, location.href);
      return url.origin === location.origin && (url.pathname + url.search) === target;
    });
    if (!exact) return false;
    exact.click();
    return true;
  })()`);
}

async function hasSoftNavTarget(page: CdpClient, targetPath: string): Promise<boolean> {
  const escaped = JSON.stringify(targetPath);
  return await evaluateValue<boolean>(page, `(() => {
    const target = ${escaped};
    return Array.from(document.querySelectorAll('a[href]')).some((link) => {
      const url = new URL(link.href, location.href);
      return url.origin === location.origin && (url.pathname + url.search) === target;
    });
  })()`).catch(() => false);
}

async function waitForRoute(page: CdpClient, targetPath: string, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const matched = await evaluateValue<boolean>(
      page,
      `(() => {
        const target = ${JSON.stringify(targetPath)};
        return (location.pathname + location.search) === target;
      })()`
    ).catch(() => false);
    if (matched) return;
    await delay(100);
  }
  throw new Error(`Timed out waiting for route ${targetPath}.`);
}

async function safeInteraction(page: CdpClient): Promise<string> {
  return await evaluateValue<string>(page, `(() => {
    const isVisible = (element) => {
      const style = window.getComputedStyle(element);
      return style.visibility !== 'hidden' && style.display !== 'none' && element.getClientRects().length > 0;
    };
    const input = Array.from(document.querySelectorAll('input:not([type=hidden]):not([disabled]), textarea:not([disabled])')).find(isVisible);
    if (input) {
      input.focus();
      input.value = input.type === 'email' ? 'bench@example.invalid' : 'benchmark';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return 'fill-input';
    }
    const buttons = Array.from(document.querySelectorAll('button:not([disabled]), [role=button]')).filter(isVisible);
    const unsafe = /approve|deny|delete|revoke|disable|enable|save|create|invite|install|register|claim|reap|archive|submit|continue|collapse|expand|refresh|theme|workspace|project|sign\\s*out|logout/i;
    const button = buttons.find((item) => !unsafe.test((item.textContent || '') + ' ' + (item.getAttribute('aria-label') || '')));
    if (button) {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return 'click-safe-button';
    }
    window.scrollBy({ top: Math.max(240, window.innerHeight / 2), behavior: 'instant' });
    return 'scroll';
  })()`);
}

async function routeWorkflowInteraction(page: CdpClient, route: FrontendRouteSpec): Promise<string> {
  return await evaluateValue<string>(page, `(() => {
    const routePath = ${JSON.stringify(route.path)};
    const isVisible = (element) => {
      const style = window.getComputedStyle(element);
      return style.visibility !== 'hidden' && style.display !== 'none' && element.getClientRects().length > 0;
    };
    const fill = (selector, value) => {
      const input = Array.from(document.querySelectorAll(selector)).find(isVisible);
      if (!input) return false;
      input.focus();
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    };
    const clickText = (pattern) => {
      const buttons = Array.from(document.querySelectorAll('button:not([disabled]), [role=button], a[href]')).filter(isVisible);
      const target = buttons.find((item) => pattern.test((item.textContent || '') + ' ' + (item.getAttribute('aria-label') || '')));
      if (!target) return false;
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return true;
    };
    if (routePath === '/login') {
      if (fill('input[type=email], input[name*=email i], input:not([type=hidden])', 'bench@example.invalid')) return 'workflow.login-fill-email';
    }
    if (routePath.startsWith('/documents')) {
      if (fill('input[type=search], input[placeholder*=Search i], input[aria-label*=Search i]', 'serai')) return 'workflow.documents-search';
      window.scrollBy({ top: Math.max(360, window.innerHeight * 0.75), behavior: 'instant' });
      return 'workflow.documents-scroll';
    }
    if (routePath === '/graph' || routePath === '/documents/graph') {
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: Math.round(window.innerWidth * 0.55), clientY: Math.round(window.innerHeight * 0.45) }));
      window.scrollBy({ left: 80, top: 120, behavior: 'instant' });
      return 'workflow.graph-pan';
    }
    if (routePath.startsWith('/fleet')) {
      if (clickText(/history|hygiene|active|verification/i)) return 'workflow.fleet-tab';
      window.scrollBy({ top: Math.max(300, window.innerHeight * 0.6), behavior: 'instant' });
      return 'workflow.fleet-scroll';
    }
    if (routePath.startsWith('/activity')) {
      if (clickText(/history|live|timeline/i)) return 'workflow.activity-switch';
      window.scrollBy({ top: Math.max(300, window.innerHeight * 0.6), behavior: 'instant' });
      return 'workflow.activity-scroll';
    }
    if (routePath === '/approvals' || routePath === '/receipts' || routePath === '/tools' || routePath === '/skills') {
      if (fill('input[type=search], input[placeholder*=Search i], input[aria-label*=Search i]', 'demo')) return 'workflow.search-filter';
      window.scrollBy({ top: Math.max(300, window.innerHeight * 0.6), behavior: 'instant' });
      return 'workflow.operator-scroll';
    }
    if (routePath.startsWith('/workspace') || routePath === '/settings' || routePath === '/projects') {
      window.scrollBy({ top: Math.max(300, window.innerHeight * 0.6), behavior: 'instant' });
      return 'workflow.workspace-scroll';
    }
    if (routePath === '/') {
      window.scrollBy({ top: Math.max(420, window.innerHeight * 0.8), behavior: 'instant' });
      return 'workflow.marketing-scroll';
    }
    return '';
  })()`);
}

async function configuredInteraction(page: CdpClient, route: FrontendRouteSpec): Promise<string> {
  const workflowAction = await routeWorkflowInteraction(page, route);
  return workflowAction || await safeInteraction(page);
}

async function configurePage(page: CdpClient, profile: FrontendBenchmarkProfile): Promise<void> {
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Network.enable");
  await page.send("Performance.enable");
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: profile.viewport.width,
    height: profile.viewport.height,
    deviceScaleFactor: profile.deviceScaleFactor,
    mobile: profile.mobile
  });
  await page.send("Emulation.setTouchEmulationEnabled", {
    enabled: profile.mobile,
    maxTouchPoints: profile.mobile ? 5 : 0
  }).catch(() => undefined);
  if (profile.reducedMotion) {
    await page.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }]
    }).catch(() => undefined);
  }
  if (profile.cpuThrottleRate) {
    await page.send("Emulation.setCPUThrottlingRate", { rate: profile.cpuThrottleRate }).catch(() => undefined);
  }
  if (profile.network) {
    await page.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: profile.network.latencyMs,
      downloadThroughput: profile.network.downloadThroughputBytesPerSec,
      uploadThroughput: profile.network.uploadThroughputBytesPerSec,
      connectionType: "cellular3g"
    }).catch(() => undefined);
  }
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: INIT_SCRIPT });
}

// Stable per-route synthetic id for a dynamic segment. `task:<uuid>` is a valid
// fleet group-key shape, so /fleet/[key] runs its real component (200 + real DAO
// path, rendering its own empty/not-found branch) instead of carrying the literal
// `__bench__` placeholder. Deterministic (seeded by route id) so reruns hit the
// same URL.
function syntheticDynamicId(route: FrontendRouteSpec): string {
  const seed = createHash("sha256").update(`serai-bench-dyn:${route.id}`).digest("hex");
  const uuid = `${seed.slice(0, 8)}-${seed.slice(8, 12)}-${seed.slice(12, 16)}-${seed.slice(16, 20)}-${seed.slice(20, 32)}`;
  return `task:${uuid}`;
}

// Real dynamic-route ids sampled from the dataset the benchmark runs against.
// The demo dataset currently seeds zero delegation fleets, so this is empty and
// syntheticDynamicId fires; it is the wired upgrade point for when fixtures seed
// a fleet (map route id "fleet-key" -> a real fleet group key).
function resolveDynamicRouteIds(_options: FrontendBenchmarkOptions): DynamicRouteIdMap {
  return {};
}

function selectRoutes(
  routes: FrontendRouteSpec[],
  options: FrontendBenchmarkOptions,
  dynamicIds: DynamicRouteIdMap
): FrontendRouteSpec[] {
  let selected = routes;
  if (options.routeFilter) {
    selected = selected.filter((route) => route.path.includes(options.routeFilter!) || route.id.includes(options.routeFilter!));
  }
  if (options.routeLimit && options.routeLimit > 0) selected = selected.slice(0, options.routeLimit);
  return materializeDynamicRoutes(selected, dynamicIds, syntheticDynamicId);
}

async function runFlow(input: {
  page: CdpClient;
  tracker: ReturnType<typeof requestTracker>;
  route: FrontendRouteSpec;
  nextRoute?: FrontendRouteSpec;
  rep: number;
  cacheMode: FrontendCacheMode;
  profile: FrontendBenchmarkProfile;
  baseUrl: string;
  marketingUrl: string;
}): Promise<FrontendFlowResult> {
  const flowStarted = performance.now();
  const flowIso = new Date().toISOString();
  const flowId = `${input.profile.name}.${input.route.id}.r${input.rep}.${input.cacheMode}`;
  const steps: FrontendStepResult[] = [];
  const url = absoluteRouteUrl(input.route, input.baseUrl, input.marketingUrl);
  await input.page.send("Network.setCacheDisabled", { cacheDisabled: input.cacheMode === "cold" });
  if (input.cacheMode === "cold") await input.page.send("Network.clearBrowserCache").catch(() => ({}));

  const loadContext = await beginStep(input.page, input.tracker, {
    id: `${flowId}.load`,
    name: `Load ${input.route.path}`,
    kind: "load",
    route: input.route.path,
    cacheMode: input.cacheMode,
    profile: input.profile.name
  });
  steps.push(await navigateStep(input.page, input.tracker, url, loadContext));

  const interactionContext = await beginStep(input.page, input.tracker, {
    id: `${flowId}.interaction`,
    name: `Interact with ${input.route.path}`,
    kind: "interaction",
    route: input.route.path,
    cacheMode: input.cacheMode,
    profile: input.profile.name
  });
  let interactionStatus: "ok" | "error" = "ok";
  let interactionError: string | undefined;
  let interactionAction: string | undefined;
  try {
    interactionAction = await configuredInteraction(input.page, input.route);
    await delay(interactionAction === "scroll" ? 150 : 350);
  } catch (error) {
    interactionStatus = "error";
    interactionError = error instanceof Error ? error.message : String(error);
  }
  const interactionStep = await finishStep(input.page, input.tracker, interactionContext, interactionStatus, interactionError);
  steps.push({
    ...interactionStep,
    ...(interactionAction ? { interactionAction } : {})
  });

  const next = input.nextRoute && input.nextRoute.origin === input.route.origin ? input.nextRoute : undefined;
  const hasTarget = next ? await hasSoftNavTarget(input.page, next.path) : false;
  const softNavigation: NonNullable<FrontendFlowResult["softNavigation"]> = next && hasTarget
    ? { status: "attempted", targetRoute: next.path }
    : { status: "not-attempted", targetRoute: next?.path ?? null, reason: next ? "target-not-present" : "no-same-origin-next-route" };
  if (next && hasTarget) {
    const softContext = await beginStep(input.page, input.tracker, {
      id: `${flowId}.soft-nav`,
      name: `Soft navigate ${input.route.path} to ${next.path}`,
      kind: "soft-nav",
      route: input.route.path,
      targetRoute: next.path,
      cacheMode: input.cacheMode,
      profile: input.profile.name
    });
    let softStatus: "ok" | "error" = "ok";
    let softError: string | undefined;
    try {
      const clicked = await clickSoftNav(input.page, next.path);
      if (!clicked) throw new Error(`No same-origin link found for ${next.path}.`);
      await waitForRoute(input.page, next.path, DEFAULT_TIMEOUT_MS);
    } catch (error) {
      softStatus = "error";
      softError = error instanceof Error ? error.message : String(error);
    }
    steps.push(await finishStep(input.page, input.tracker, softContext, softStatus, softError));
  }

  const status = steps.every((step) => step.status === "ok") ? "ok" : "error";
  return {
    id: flowId,
    route: input.route,
    rep: input.rep,
    cacheMode: input.cacheMode,
    profile: input.profile.name,
    status,
    startedAt: flowIso,
    durationMs: roundFrontendMetric(performance.now() - flowStarted),
    steps,
    softNavigation,
    ...(status === "error" ? { error: steps.find((step) => step.error)?.error ?? "one_or_more_steps_failed" } : {})
  };
}

export async function runFrontendBenchmark(options: FrontendBenchmarkOptions): Promise<FrontendBenchmarkRunResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const viewport = options.viewport ?? DEFAULT_VIEWPORT;
  const profiles = resolveBenchmarkProfiles(options, viewport);
  const reps = Math.max(1, Math.floor(options.reps ?? 1));
  const surface = options.surface ?? "codex";
  const port = options.port ?? 3091;
  const baseUrl = options.baseUrl ?? `http://app.localhost:${port}`;
  const marketingUrl = options.marketingUrl ?? inferMarketingUrl(baseUrl);
  const cacheModes = options.cacheModes ?? ["cold", "warm"];
  const webMode = options.webMode ?? "dev";
  const startedAt = new Date().toISOString();
  const codeVersion = options.codeVersion ?? process.env.SERAI_COMMIT ?? "dev";
  const runId = options.runId ?? `bench_frontend_${sha({
    startedAt,
    workspaceId: options.workspaceId,
    projectId: options.projectId,
    actorId: options.actorId,
    baseUrl,
    reps,
    cacheModes,
    profiles: profiles.map((profile) => profile.name)
  }).slice(0, 16)}`;
  const allRoutes = discoverFrontendRoutes(options.repoRoot);
  const dynamicIds = resolveDynamicRouteIds(options);
  const routes = selectRoutes(allRoutes, options, dynamicIds);
  if (routes.length === 0) throw new Error("No frontend routes discovered for benchmark run.");
  const apiProbeSpecs = options.includeApiProbes === false
    ? []
    : discoverFrontendApiProbes(routes, options.apiProbeLimit);

  let web: Awaited<ReturnType<typeof startWebServer>> | undefined;
  let chrome: Awaited<ReturnType<typeof launchChrome>> | undefined;
  const flows: FrontendFlowResult[] = [];
  let apiProbes: FrontendApiProbeResult[] = [];
  let frontendBuild: FrontendBuildEvidence | undefined;
  try {
    web = options.startWeb
      ? await startWebServer({
          repoRoot: options.repoRoot,
          port,
          baseUrl,
          timeoutMs,
          webMode,
          buildTimeoutMs: options.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS
        })
      : undefined;
    if (!web) await waitForHttpOk(probeUrl(baseUrl), timeoutMs);

    if (webMode === "build" && web) {
      const before = captureFrontendBuildIdentity(options.repoRoot);
      frontendBuild = { before, after: before };
    }

    apiProbes = await runApiProbes({
      specs: apiProbeSpecs,
      options,
      baseUrl,
      timeoutMs
    });

    chrome = await launchChrome({
      browserPath: options.browserPath ?? defaultChromePath(),
      port: await reservePort(),
      headless: options.headless ?? true,
      viewport,
      timeoutMs
    });
    for (let rep = 0; rep < reps; rep += 1) {
      for (const profile of profiles) {
        for (const cacheMode of cacheModes) {
          for (let index = 0; index < routes.length; index += 1) {
            const route = routes[index]!;
            const nextRoute = routes.length > 1 ? routes[(index + 1) % routes.length] : undefined;
            let page: CdpClient | undefined;
            let tracker: ReturnType<typeof requestTracker> | undefined;
            try {
              page = await chrome.createPage();
              await configurePage(page, profile);
              tracker = requestTracker(page);
              flows.push(await runFlow({
                page,
                tracker,
                route,
                nextRoute,
                rep,
                cacheMode,
                profile,
                baseUrl,
                marketingUrl
              }));
            } finally {
              tracker?.off();
              if (page) await page.close();
            }
          }
        }
      }
    }
  } finally {
    if (frontendBuild) frontendBuild.after = captureFrontendBuildIdentity(options.repoRoot);
    chrome?.close();
    web?.close();
  }

  const flowSpans = spansFromFlows({
    flows,
    startedAt,
    workspaceId: options.workspaceId,
    projectId: options.projectId,
    actorId: options.actorId,
    surface,
    runId,
    codeVersion
  });
  const apiSpans = spansFromApiProbes({
    apiProbes,
    startedAt,
    workspaceId: options.workspaceId,
    projectId: options.projectId,
    actorId: options.actorId,
    surface,
    runId,
    codeVersion,
    startOffsetMs: flows.reduce((sum, flow) => sum + flow.durationMs, 0)
  });
  const spans = [...flowSpans, ...apiSpans];
  const report = buildFrontendLatencyReport(runId, spans);
  const frontend = buildFrontendBenchmarkReport({
    headless: options.headless ?? true,
    viewport,
    profiles,
    evidence: frontendBenchmarkEvidence({
      options,
      webMode,
      startedByBenchmark: Boolean(options.startWeb),
      discoveredRouteCount: allRoutes.length,
      selectedRouteCount: routes.length,
      reps,
      cacheModes,
      profiles,
      apiProbeSpecs,
      apiProbes
    }),
    routeCount: routes.length,
    routes,
    flows,
    apiProbes
  });
  const failedScenarioCount = flows.filter((flow) => flow.status === "error").length +
    apiProbes.filter((probe) => probe.status === "error").length;
  const scenarios = [
    ...scenarioPayloads(flows, spans, report),
    ...apiProbePayloads(apiProbes, spans)
  ];
  return {
    suite: "frontend-ux",
    ...(frontendBuild ? { frontendBuild } : {}),
    runId,
    startedAt,
    workspaceId: options.workspaceId,
    ...(options.projectId ? { projectId: options.projectId } : {}),
    ...(options.actorId ? { actorId: options.actorId } : {}),
    surface,
    reps,
    scenarioCount: scenarios.length,
    spanCount: spans.length,
    failedScenarioCount,
    scenarios,
    frontend,
    report,
    reportCommand: `hub bench-frontend-report --session ${runId} --json`,
    spans
  };
}
