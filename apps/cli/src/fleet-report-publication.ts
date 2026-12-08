import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { MAX_PROGRAM_REPORT_BYTES } from "./fleet-program-contract.js";

const REPORT_PUBLISH_TIMEOUT_MS = 15_000;
const REPORT_PUBLISHER_SCRIPT = String.raw`
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync
} from "node:fs";

const [expectedDev, expectedIno, expectedUid, temporaryName, finalName, rawLimit] = process.argv.slice(1);
const maxBytes = Number(rawLimit);
let directoryFd;
let temporaryFd;
let finalFd;
let temporaryCreated = false;
let finalCreated = false;
let committed = false;

function sameDirectory(stats) {
  return (
    stats.isDirectory() &&
    stats.dev.toString() === expectedDev &&
    stats.ino.toString() === expectedIno &&
    stats.uid.toString() === expectedUid &&
    Number(stats.mode & 0o777n) === 0o700
  );
}

function readBounded(fd, expectedBytes) {
  const buffer = Buffer.allocUnsafe(expectedBytes + 1);
  let bytesRead = 0;
  while (bytesRead < buffer.byteLength) {
    const count = readSync(
      fd,
      buffer,
      bytesRead,
      buffer.byteLength - bytesRead,
      bytesRead
    );
    if (count === 0) break;
    bytesRead += count;
  }
  return { bytesRead, payload: buffer.subarray(0, Math.min(bytesRead, expectedBytes)) };
}

async function waitForCommitRelease() {
  if (typeof process.send !== "function") {
    throw new Error("anchored publisher control channel is unavailable");
  }
  const release = new Promise((resolve, reject) => {
    process.once("message", (message) => {
      if (message !== "continue") {
        reject(new Error("anchored publisher received an invalid release signal"));
        return;
      }
      resolve();
    });
    process.once("disconnect", () => {
      reject(new Error("anchored publisher control channel closed before release"));
    });
  });
  await new Promise((resolve, reject) => {
    process.send("staged", (error) => error ? reject(error) : resolve());
  });
  try {
    await release;
  } finally {
    if (process.connected) process.disconnect();
  }
}

try {
  if (
    !/^[0-9]+$/.test(expectedDev ?? "") ||
    !/^[0-9]+$/.test(expectedIno ?? "") ||
    !/^[0-9]+$/.test(expectedUid ?? "") ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > ${MAX_PROGRAM_REPORT_BYTES} ||
    !/^\.[a-z0-9][a-z0-9-]{0,63}\.[a-f0-9]{32}\.tmp$/.test(temporaryName ?? "") ||
    !/^[a-z0-9][a-z0-9-]{0,63}\.json$/.test(finalName ?? "")
  ) {
    throw new Error("invalid anchored publisher arguments");
  }

  const pathStats = lstatSync(".", { bigint: true });
  if (!sameDirectory(pathStats)) throw new Error("reports directory identity mismatch");
  directoryFd = openSync(
    ".",
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  );
  if (!sameDirectory(fstatSync(directoryFd, { bigint: true }))) {
    throw new Error("reports directory descriptor mismatch");
  }

  const chunks = [];
  let payloadBytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    payloadBytes += buffer.byteLength;
    if (payloadBytes > maxBytes) throw new Error("report payload exceeds anchored publisher limit");
    chunks.push(buffer);
  }
  if (payloadBytes < 1) throw new Error("report payload is empty");
  const payload = Buffer.concat(chunks, payloadBytes);

  temporaryFd = openSync(
    temporaryName,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600
  );
  temporaryCreated = true;
  fchmodSync(temporaryFd, 0o600);
  writeFileSync(temporaryFd, payload);
  fsyncSync(temporaryFd);
  const stagedStats = fstatSync(temporaryFd, { bigint: true });
  if (
    !stagedStats.isFile() ||
    stagedStats.uid.toString() !== expectedUid ||
    stagedStats.nlink !== 1n ||
    Number(stagedStats.mode & 0o777n) !== 0o600 ||
    stagedStats.size !== BigInt(payloadBytes)
  ) {
    throw new Error("staged report file invariant failed");
  }
  await waitForCommitRelease();

  try {
    linkSync(temporaryName, finalName);
    finalCreated = true;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code !== "EEXIST") throw error;
    finalFd = openSync(finalName, constants.O_RDONLY | constants.O_NOFOLLOW);
    const existingStats = fstatSync(finalFd, { bigint: true });
    if (
      !existingStats.isFile() ||
      existingStats.uid.toString() !== expectedUid ||
      existingStats.nlink !== 1n ||
      Number(existingStats.mode & 0o777n) !== 0o600 ||
      existingStats.size !== BigInt(payloadBytes)
    ) {
      throw new Error("report already exists but violates the publication invariant");
    }
    const existing = readBounded(finalFd, payloadBytes);
    if (existing.bytesRead !== payloadBytes || !existing.payload.equals(payload)) {
      throw new Error("report already exists with different content");
    }
    closeSync(finalFd);
    finalFd = undefined;
    unlinkSync(temporaryName);
    temporaryCreated = false;
    closeSync(temporaryFd);
    temporaryFd = undefined;
    fsyncSync(directoryFd);
    committed = true;
    process.stdout.write("ok\n");
  }

  if (!committed) {
    finalFd = openSync(finalName, constants.O_RDONLY | constants.O_NOFOLLOW);
    const linkedStats = fstatSync(finalFd, { bigint: true });
    if (
      !linkedStats.isFile() ||
      linkedStats.dev !== stagedStats.dev ||
      linkedStats.ino !== stagedStats.ino ||
      linkedStats.uid.toString() !== expectedUid ||
      linkedStats.nlink !== 2n ||
      Number(linkedStats.mode & 0o777n) !== 0o600 ||
      linkedStats.size !== BigInt(payloadBytes)
    ) {
      throw new Error("published report is not the staged file inode");
    }
    const linked = readBounded(finalFd, payloadBytes);
    if (linked.bytesRead !== payloadBytes || !linked.payload.equals(payload)) {
      throw new Error("published report content changed before commit");
    }

    unlinkSync(temporaryName);
    temporaryCreated = false;
    const finalStats = fstatSync(finalFd, { bigint: true });
    if (
      !finalStats.isFile() ||
      finalStats.dev !== stagedStats.dev ||
      finalStats.ino !== stagedStats.ino ||
      finalStats.uid.toString() !== expectedUid ||
      finalStats.nlink !== 1n ||
      Number(finalStats.mode & 0o777n) !== 0o600 ||
      finalStats.size !== BigInt(payloadBytes)
    ) {
      throw new Error("published report file invariant failed");
    }
    closeSync(finalFd);
    finalFd = undefined;
    closeSync(temporaryFd);
    temporaryFd = undefined;
    fsyncSync(directoryFd);
    committed = true;
    process.stdout.write("ok\n");
  }
} catch (error) {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  const message = code === "EEXIST"
    ? "report already exists"
    : error instanceof Error
      ? error.message
      : "anchored report publication failed";
  process.stderr.write(message + "\n");
  process.exitCode = 1;
} finally {
  if (temporaryFd !== undefined) {
    try { closeSync(temporaryFd); } catch {}
  }
  if (finalFd !== undefined) {
    try { closeSync(finalFd); } catch {}
  }
  if (!committed && finalCreated) {
    try { unlinkSync(finalName); } catch {}
  }
  if (temporaryCreated) {
    try { unlinkSync(temporaryName); } catch {}
  }
  if (directoryFd !== undefined) {
    try { closeSync(directoryFd); } catch {}
  }
  if (process.connected) {
    try { process.disconnect(); } catch {}
  }
}
`;

export interface ProgramReportPublicationHooks {
  /** Test seam: runs after spawn established the child cwd and before payload delivery. */
  afterPublisherSpawn?: (input: { directory: string }) => void | Promise<void>;
  /** Test seam: runs after the staged inode is retained and before its hardlink is created. */
  afterTemporaryStage?: (input: {
    directory: string;
    temporaryName: string;
  }) => void | Promise<void>;
  /** Synchronous effect-time guard immediately before the staged inode is committed. */
  beforeCommit?: () => void;
}

export async function publishAnchoredProgramReport(input: {
  directory: string;
  expected: { dev: bigint; ino: bigint; uid: bigint };
  name: string;
  serialized: string;
  hooks?: ProgramReportPublicationHooks;
}): Promise<void> {
  const temporaryName = `.${input.name}.${randomUUID().replaceAll("-", "")}.tmp`;
  const finalName = `${input.name}.json`;
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      REPORT_PUBLISHER_SCRIPT,
      input.expected.dev.toString(),
      input.expected.ino.toString(),
      input.expected.uid.toString(),
      temporaryName,
      finalName,
      String(MAX_PROGRAM_REPORT_BYTES)
    ],
    {
      cwd: input.directory,
      // Do not inherit NODE_OPTIONS, credentials, or mutable loader state into
      // the fixed publisher. process.execPath is absolute; PATH is only a
      // conservative runtime fallback.
      env: { PATH: dirname(process.execPath) },
      stdio: ["pipe", "pipe", "pipe", "ipc"] as const
    }
  );
  const publisherInput = child.stdin;
  const publisherOutput = child.stdout;
  const publisherError = child.stderr;
  if (!publisherInput || !publisherOutput || !publisherError) {
    child.kill("SIGKILL");
    throw new Error("fleet program report publisher pipes are unavailable");
  }
  publisherInput.on("error", () => undefined);
  let stdout = "";
  let stderr = "";
  const appendBounded = (current: string, chunk: Buffer): string => {
    if (current.length >= 16_384) return current;
    return (current + chunk.toString("utf8")).slice(0, 16_384);
  };
  publisherOutput.on("data", (chunk: Buffer) => {
    stdout = appendBounded(stdout, chunk);
  });
  publisherError.on("data", (chunk: Buffer) => {
    stderr = appendBounded(stderr, chunk);
  });

  const completion = new Promise<{ code: number; error?: Error }>((resolveCompletion) => {
    let settled = false;
    const finish = (result: { code: number; error?: Error }): void => {
      if (settled) return;
      settled = true;
      resolveCompletion(result);
    };
    child.once("error", (error) => finish({ code: 1, error }));
    child.once("exit", (code) => finish({ code: typeof code === "number" ? code : 1 }));
  });
  const spawned = new Promise<void>((resolveSpawned, rejectSpawned) => {
    child.once("spawn", resolveSpawned);
    child.once("error", rejectSpawned);
  });
  const staged = new Promise<void>((resolveStaged, rejectStaged) => {
    child.once("message", (message) => {
      if (message === "staged") {
        resolveStaged();
        return;
      }
      rejectStaged(new Error("fleet program report publisher sent an invalid stage signal"));
    });
    child.once("error", rejectStaged);
    child.once("exit", () => {
      rejectStaged(new Error("fleet program report publisher exited before staging"));
    });
  });
  void staged.catch(() => undefined);
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
  }, REPORT_PUBLISH_TIMEOUT_MS);
  timer.unref?.();
  let publisherStaged = false;

  try {
    await spawned;
    await input.hooks?.afterPublisherSpawn?.({ directory: input.directory });
    publisherInput.end(input.serialized, "utf8");
    await staged;
    publisherStaged = true;
    await input.hooks?.afterTemporaryStage?.({
      directory: input.directory,
      temporaryName
    });
    input.hooks?.beforeCommit?.();
    await new Promise<void>((resolveRelease, rejectRelease) => {
      if (!child.connected) {
        rejectRelease(new Error("fleet program report publisher control channel closed"));
        return;
      }
      child.send("continue", (error) => {
        if (error) rejectRelease(error);
        else resolveRelease();
      });
    });
  } catch (error) {
    publisherInput.destroy();
    if (publisherStaged && child.connected) {
      try {
        child.disconnect();
      } catch {
        child.kill("SIGKILL");
      }
    } else {
      child.kill("SIGKILL");
    }
    await completion;
    clearTimeout(timer);
    throw error;
  }

  const result = await completion;
  clearTimeout(timer);
  if (result.error) {
    throw new Error(`fleet program report anchored publisher failed to start: ${result.error.message}`);
  }
  if (result.code !== 0 || stdout.trim() !== "ok") {
    throw new Error(
      `fleet program report anchored publication failed: ${stderr.trim() || `exit ${result.code}`}`
    );
  }
}
