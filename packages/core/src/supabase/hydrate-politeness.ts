import * as fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { removeLockFileIfStale } from "../store/file-lock.js";
import { createSupabaseTransportAdmission, currentSupabaseRequestPriority, SupabaseAdmissionTimeoutError, type SupabaseRequestPriority } from "../store/transient-retry.js";
import { homedir } from "node:os";
import { join } from "node:path";

const mkdir: typeof fs.mkdir = ((...args: Parameters<typeof fs.mkdir>) => boundedIO(fs.mkdir(...args))) as typeof fs.mkdir;
const readFile: typeof fs.readFile = ((...args: Parameters<typeof fs.readFile>) => boundedIO(fs.readFile(...args))) as typeof fs.readFile;
const readdir: typeof fs.readdir = ((...args: Parameters<typeof fs.readdir>) => boundedIO(fs.readdir(...args))) as typeof fs.readdir;
const stat: typeof fs.stat = ((...args: Parameters<typeof fs.stat>) => boundedIO(fs.stat(...args))) as typeof fs.stat;
const unlink: typeof fs.unlink = (path) => boundedIO(fs.unlink(path));
const open: typeof fs.open = async (...args) => {
  let timedOut = false;
  const pending = fs.open(...args);
  void pending.then((file) => { if (timedOut) void file.close(); }, () => undefined);
  try { return await boundedIO(pending); }
  catch (error) { timedOut = true; throw error; }
};

export const DEFAULT_HYDRATE_MACHINE_SLOTS = 3;
export const DEFAULT_HYDRATE_SLOT_MAX_WAIT_MS = 15_000;
export const HYDRATE_SLOT_STALE_TTL_MS = 120_000;

const HYDRATE_SLOT_POLL_MIN_MS = 150;
const HYDRATE_SLOT_POLL_SPAN_MS = 251;

export interface HydrateMachineSlotHandle {
  acquired: boolean;
  waitedMs: number;
  slotPath?: string;
  release: () => Promise<void>;
}

export interface HydrateMachineSlotOptions {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  priority?: SupabaseRequestPriority;
  slotDir?: string;
  slots?: number;
  maxWaitMs?: number;
  staleTtlMs?: number;
  random?: () => number;
  now?: () => number;
  pid?: number;
  warn?: (message: string) => void;
}

export function hydrateMachineSlots(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_HYDRATE_MACHINE_SLOTS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_HYDRATE_MACHINE_SLOTS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.floor(parsed) : DEFAULT_HYDRATE_MACHINE_SLOTS;
}

export function hydrateSlotMaxWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_HYDRATE_SLOT_MAX_WAIT_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_HYDRATE_SLOT_MAX_WAIT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_HYDRATE_SLOT_MAX_WAIT_MS;
}

/**
 * Where the machine-wide hydrate slots live: `SERAI_HYDRATE_SLOT_DIR`, else `~/.serai/cache/hydrate-slots`.
 * The override keeps test processes off the live daemon's slots. Before it, every full refresh in
 * the core suite claimed and released the operator's real slot locks, so the daemon could wait on a
 * test and a crashed test worker could strand a lock until its stale TTL (syncbloat-0923 review F4).
 */
export function hydrateSlotDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SERAI_HYDRATE_SLOT_DIR?.trim();
  return override ? override : join(homedir(), ".serai", "cache", "hydrate-slots");
}

function noSlot(waitedMs: number): HydrateMachineSlotHandle {
  return { acquired: false, waitedMs, release: async () => undefined };
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : undefined;
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

// Lock I/O is best-effort. A broken/mounted filesystem must not hold a DB request hostage.
const LOCK_IO_TIMEOUT_MS = 250;
const EMPTY_LOCK_GRACE_MS = 1_000;
let warnedAboutLockIO = false;
async function boundedIO<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("hydrate lock I/O timeout")), LOCK_IO_TIMEOUT_MS);
    })]);
  } finally { clearTimeout(timer); }
}
function warnAboutLockIO(warn: (message: string) => void) {
  if (warnedAboutLockIO) return;
  warnedAboutLockIO = true;
  warn("[serai] machine admission unavailable; using process-local admission");
}
let bootIdentity: Promise<string> | undefined;
async function processStart(pid: number): Promise<string | undefined> {
  if (process.platform !== "linux") return undefined;
  try {
    const raw = await readFile(`/proc/${pid}/stat`, "utf8");
    // comm may itself contain spaces and parentheses. starttime is field 22.
    bootIdentity ??= readFile("/proc/sys/kernel/random/boot_id", "utf8");
    return `${(await bootIdentity).trim()}:${raw.slice(raw.lastIndexOf(")") + 2).split(" ")[19]}`;
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ESRCH") return undefined;
    throw error;
  }
}
async function staleSlot(slotPath: string, now: number, staleTtlMs: number): Promise<boolean> {
  try {
    const metadata = await stat(slotPath);
    if (!metadata.isFile()) throw new Error("hydrate lock is not a regular file");
    if (now - metadata.mtimeMs > staleTtlMs) return true;
    let raw: { pid?: number; processStart?: string };
    try { raw = JSON.parse(await readFile(slotPath, "utf8")); }
    catch (error) {
      if (error instanceof SyntaxError) return now - metadata.mtimeMs >= EMPTY_LOCK_GRACE_MS;
      throw error;
    }
    if (!Number.isInteger(raw.pid) || Number(raw.pid) <= 0) return now - metadata.mtimeMs >= EMPTY_LOCK_GRACE_MS;
    if (!processIsAlive(raw.pid!)) return true;
    return raw.processStart !== undefined && raw.processStart !== await processStart(raw.pid!);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

/**
 * Take a dead reclaimer's guard out of the way. The caller has already judged the guard stale, but
 * a bare unlink after that judgement removes whatever is at the path by then: two reclaimers that
 * both judged the same abandoned guard would each unlink, the second one deleting the guard the
 * first had just claimed, and both would then reclaim the slot under "their" guard. So the removal
 * goes through the lock module's claim, which unlinks only the file that was judged.
 *
 * The guard is judged again here, synchronously, by the two rules that need no further I/O wait:
 * older than the grace, or owned by a pid that is gone. A guard that is stale only because its pid
 * was reused (the Linux process-start rule) is left to age past the grace, at most a second later.
 * These few calls are synchronous and so not under the lock I/O time bound; they run only after
 * the bounded judgement above has just read the same guard. The removal's own limits are the ones
 * documented on `removeLockFileIfStale`.
 */
function removeStaleReclaimGuard(guardPath: string, now: () => number): void {
  removeLockFileIfStale(guardPath, (path, mtimeMs) => {
    if (now() - mtimeMs > EMPTY_LOCK_GRACE_MS) return true;
    let pid: unknown;
    try { pid = (JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown }).pid; }
    catch { return false; }
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 && !processIsAlive(pid);
  });
}

async function claimSlot(slotPath: string, pid: number, startedAt: string, waitedMs: number,
  ttl: number, warn: (message: string) => void): Promise<HydrateMachineSlotHandle | undefined> {
  const identity = await processStart(pid);
  let file;
  try { file = await open(slotPath, "wx"); }
  catch (error) { if (errorCode(error) === "EEXIST") return undefined; throw error; }
  const token = randomUUID();
  try { await boundedIO(file.writeFile(JSON.stringify({ pid, processStart: identity, startedAt, token }))); }
  catch (error) {
    await boundedIO(file.close()).catch(() => undefined);
    await unlink(slotPath).catch(() => undefined);
    throw error;
  }
  // Renew the held inode, never a replacement owner's path. A stopped/crashed
  // process loses its lease even if its PID survives or is reused.
  const renewal = setInterval(() => {
    const at = new Date();
    void boundedIO(file.utimes(at, at)).catch(() => warnAboutLockIO(warn));
  }, Math.max(10, Math.floor(ttl / 3)));
  renewal.unref();
  let released = false;
  return {
    acquired: true, waitedMs, slotPath,
    release: async () => {
      if (released) return;
      released = true;
      clearInterval(renewal);
      await boundedIO((async () => {
        await file.close();
        const raw = JSON.parse(await readFile(slotPath, "utf8")) as { token?: string };
        if (raw.token === token) await unlink(slotPath);
      })()).catch(() => undefined);
    }
  };
}

const localAdmissions = new Map<string, ReturnType<typeof createSupabaseTransportAdmission>>();

function pollDelayMs(random: () => number): number {
  const normalized = Math.max(0, Math.min(0.999_999_999_999_999_9, random()));
  return HYDRATE_SLOT_POLL_MIN_MS + Math.floor(normalized * HYDRATE_SLOT_POLL_SPAN_MS);
}

async function acquireDiskSlot(options: HydrateMachineSlotOptions = {}): Promise<HydrateMachineSlotHandle> {
  const env = options.env ?? process.env;
  const priority = options.priority ?? currentSupabaseRequestPriority();
  const requestedSlots = options.slots ?? hydrateMachineSlots(env);
  const slots = Number.isFinite(requestedSlots) ? Math.floor(requestedSlots) : DEFAULT_HYDRATE_MACHINE_SLOTS;
  if (slots <= 0) return noSlot(0);

  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const requestedMaxWaitMs = options.maxWaitMs ?? hydrateSlotMaxWaitMs(env);
  const maxWaitMs = Number.isFinite(requestedMaxWaitMs)
    ? Math.max(0, Math.floor(requestedMaxWaitMs))
    : DEFAULT_HYDRATE_SLOT_MAX_WAIT_MS;
  const staleTtlMs = Number.isFinite(options.staleTtlMs)
    ? Math.max(1, Math.floor(options.staleTtlMs!)) : HYDRATE_SLOT_STALE_TTL_MS;
  const slotDir = options.slotDir ?? hydrateSlotDir(env);
  const pid = options.pid ?? process.pid;
  const startedAt = now();

  await mkdir(slotDir, { recursive: true });

  const waiterPath = join(slotDir, `interactive-${pid}-${randomUUID()}.wait`);
  let waiting = false;
  try {
    for (;;) {
      options.signal?.throwIfAborted();
      let interactiveWaiting = false;
      if (priority === "background") {
        for (const name of await readdir(slotDir)) {
          if (!name.startsWith("interactive-") || !name.endsWith(".wait")) continue;
          const waiterPid = Number(name.split("-")[1]);
          if (processIsAlive(waiterPid) && !await staleSlot(join(slotDir, name), now(), maxWaitMs + EMPTY_LOCK_GRACE_MS)) interactiveWaiting = true;
          else await unlink(join(slotDir, name)).catch(() => undefined);
        }
      }
      let reclaimed = false;
      for (let index = 0; !interactiveWaiting && index < slots; index += 1) {
        const slotPath = join(slotDir, `slot-${index}.lock`);
        const handle = await claimSlot(slotPath, pid, new Date(startedAt).toISOString(), Math.max(0, now() - startedAt), staleTtlMs, warn);
        if (handle) return handle;
        if (await staleSlot(slotPath, now(), staleTtlMs)) {
          // Serialize reclaimers and re-check under the guard: a second reclaimer must
          // never unlink a new owner's lock after observing the old stale inode.
          const guardPath = `${slotPath}.reclaim.lock`;
          if (await staleSlot(guardPath, now(), EMPTY_LOCK_GRACE_MS)) removeStaleReclaimGuard(guardPath, now);
          const guard = await claimSlot(guardPath, pid, new Date(startedAt).toISOString(), 0, EMPTY_LOCK_GRACE_MS, warn);
          if (guard) {
            try {
              if (await staleSlot(slotPath, now(), staleTtlMs)) {
                await unlink(slotPath).catch((error) => { if (errorCode(error) !== "ENOENT") throw error; });
                reclaimed = true;
              }
            } finally { await guard.release(); }
          }
        }
      }
      if (reclaimed) continue;

      const waitedMs = Math.max(0, now() - startedAt);
      if (waitedMs >= maxWaitMs) {
        throw new SupabaseAdmissionTimeoutError(waitedMs);
      }
      if (!waiting && priority !== "background") {
        await boundedIO((await open(waiterPath, "wx")).close());
        await boundedIO(fs.writeFile(waiterPath, JSON.stringify({ pid, processStart: await processStart(pid) })));
        waiting = true;
      }
      const delayMs = Math.min(pollDelayMs(random), maxWaitMs - waitedMs);
      await new Promise<void>((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(options.signal!.reason); };
        const timer = setTimeout(() => { options.signal?.removeEventListener("abort", abort); resolve(); }, delayMs);
        options.signal?.addEventListener("abort", abort, { once: true });
        if (options.signal?.aborted) { options.signal.removeEventListener("abort", abort); abort(); }
      });
    }
  } finally {
    if (waiting) await unlink(waiterPath).catch(() => undefined);
  }
}

/**
 * The hydration budget a full refresh still has after queueing `waitedMs` for its machine slot (I1-2).
 *
 * The caller's budget is an end-to-end ceiling, so the slot wait is subtracted before the refresh
 * starts its own budget clock. An unbounded budget (absent, non-finite or not positive, the same
 * reading refresh.ts applies) stays exactly as given. A bounded one never drops below 1 ms, because
 * a non-positive value would read as unbounded downstream.
 */
export function hydrationBudgetAfterSlotWait(hydrationBudgetMs: number | undefined, waitedMs: number): number | undefined {
  if (!Number.isFinite(hydrationBudgetMs) || Number(hydrationBudgetMs) <= 0) return hydrationBudgetMs;
  const waited = Number.isFinite(waitedMs) && waitedMs > 0 ? Math.floor(waitedMs) : 0;
  return Math.max(1, Math.floor(Number(hydrationBudgetMs)) - waited);
}

/** Machine leases supplement local admission; lock infrastructure never disables DB access. */
export async function acquireHydrateMachineSlot(options: HydrateMachineSlotOptions = {}): Promise<HydrateMachineSlotHandle> {
  const requested = options.slots ?? hydrateMachineSlots(options.env);
  if (requested <= 0) return noSlot(0);
  const slots = Number.isFinite(requested) ? Math.floor(requested) : DEFAULT_HYDRATE_MACHINE_SLOTS;
  const key = options.slotDir ?? hydrateSlotDir(options.env);
  let local = localAdmissions.get(key);
  if (!local) {
    local = createSupabaseTransportAdmission({ limit: slots, maxWaitMs: options.maxWaitMs ?? hydrateSlotMaxWaitMs(options.env) });
    localAdmissions.set(key, local);
  }
  const started = Date.now();
  const maxWaitMs = options.maxWaitMs ?? hydrateSlotMaxWaitMs(options.env);
  const releaseLocal = await local.acquire(options.signal, options.priority, maxWaitMs);
  try {
    let disk: HydrateMachineSlotHandle;
    try { disk = await acquireDiskSlot({ ...options, maxWaitMs: Math.max(0, maxWaitMs - (Date.now() - started)) }); }
    catch (error) {
      if (options.signal?.aborted || error instanceof SupabaseAdmissionTimeoutError) throw error;
      warnAboutLockIO(options.warn ?? console.warn);
      disk = noSlot(0);
    }
    return { ...disk, release: async () => { try { await disk.release(); } finally { releaseLocal("cancelled"); } } };
  } catch (error) { releaseLocal("cancelled"); throw error; }
}
