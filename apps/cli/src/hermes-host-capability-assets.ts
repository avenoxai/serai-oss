import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync
} from "node:fs";
import type { BigIntStats } from "node:fs";
import { join } from "node:path";

export const HERMES_HOST_CAPABILITY_ASSET_MANIFEST_B64 =
  "eyJraW5kIjoiaGVybWVzLWhvc3QtY2FwYWJpbGl0eS1hc3NldHMudjEiLCJhc3NldHMiOlt7Im5hbWUiOiJoZXJtZXMtaG9zdC1jYXBhYmlsaXR5LXByb2JlLnB5Iiwic2hhMjU2IjoiMTFhM2I4YjA5OTRhYmMzODljYjk2MmIxOTgzYjk5Y2FmNzAzMWFkNzZlZjY4NjA0MTVmYmQ1ZDBhZmNiYzQxZSIsImJ5dGVzIjoyMTM5OX0seyJuYW1lIjoiaGVybWVzX2hvc3RfY2FwYWJpbGl0eV9hdHRlc3RhdGlvbi5weSIsInNoYTI1NiI6IjBlNWEwZTVhNTc2NGM1M2UxMDM0ZmUxMGFjOTQ2YzRmYmM3Zjg1ZTU4YWMxZTE4MjEzOTY0NzRlY2I2MzZkNGMiLCJieXRlcyI6NjYzOH1dfQ==";

export type HermesHostCapabilityAsset = {
  readonly name: string;
  readonly sha256: string;
  readonly bytes: number;
};

export type HermesHostCapabilityAssetManifest = {
  readonly kind: "hermes-host-capability-assets.v1";
  readonly assets: readonly HermesHostCapabilityAsset[];
};

const REQUIRED_ASSET_NAMES = [
  "hermes-host-capability-probe.py",
  "hermes_host_capability_attestation.py"
] as const;

function parseManifest(): HermesHostCapabilityAssetManifest {
  const parsed = JSON.parse(
    Buffer.from(HERMES_HOST_CAPABILITY_ASSET_MANIFEST_B64, "base64").toString("utf8")
  ) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Hermes analyzer asset manifest is malformed");
  }
  const record = parsed as Record<string, unknown>;
  if (record.kind !== "hermes-host-capability-assets.v1" || !Array.isArray(record.assets)) {
    throw new Error("Hermes analyzer asset manifest has an unsupported kind");
  }
  const assets = record.assets.map((item): HermesHostCapabilityAsset => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Hermes analyzer asset manifest contains a malformed entry");
    }
    const asset = item as Record<string, unknown>;
    if (
      typeof asset.name !== "string" ||
      !/^[A-Za-z0-9_-]+\.py$/.test(asset.name) ||
      typeof asset.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(asset.sha256) ||
      typeof asset.bytes !== "number" ||
      !Number.isSafeInteger(asset.bytes) ||
      asset.bytes <= 0 ||
      asset.bytes > 512 * 1024
    ) {
      throw new Error("Hermes analyzer asset manifest contains an invalid entry");
    }
    return {
      name: asset.name,
      sha256: asset.sha256,
      bytes: asset.bytes
    };
  });
  if (
    assets.length !== REQUIRED_ASSET_NAMES.length ||
    new Set(assets.map((asset) => asset.name)).size !== assets.length ||
    !REQUIRED_ASSET_NAMES.every((name) => assets.some((asset) => asset.name === name))
  ) {
    throw new Error("Hermes analyzer asset manifest is incomplete");
  }
  return Object.freeze({
    kind: "hermes-host-capability-assets.v1",
    assets: Object.freeze(assets.map((asset) => Object.freeze(asset)))
  });
}

export const HERMES_HOST_CAPABILITY_ASSET_MANIFEST = parseManifest();

/**
 * The filesystem calls asset verification makes, as a seam: a host without `O_NOFOLLOW` (Windows)
 * takes a different path through them, and that path has to be testable on a host that has it.
 */
export interface HermesAssetFileSystem {
  /** `O_NOFOLLOW`, or undefined on a host whose `open` cannot refuse a symlink itself. */
  readonly noFollowFlag: number | undefined;
  readonly closeOnExecFlag: number;
  open(path: string, flags: number): number;
  lstat(path: string): BigIntStats;
  fstat(descriptor: number): BigIntStats;
  read(descriptor: number): Buffer;
  close(descriptor: number): void;
}

const NODE_HERMES_ASSET_FILE_SYSTEM: HermesAssetFileSystem = {
  noFollowFlag: "O_NOFOLLOW" in constants
    ? (constants as typeof constants & { O_NOFOLLOW: number }).O_NOFOLLOW
    : undefined,
  closeOnExecFlag: "O_CLOEXEC" in constants
    ? (constants as typeof constants & { O_CLOEXEC: number }).O_CLOEXEC
    : 0,
  open: (path, flags) => openSync(path, flags),
  lstat: (path) => lstatSync(path, { bigint: true }),
  fstat: (descriptor) => fstatSync(descriptor, { bigint: true }),
  read: (descriptor) => readFileSync(descriptor),
  close: (descriptor) => closeSync(descriptor)
};

function isExpectedRegularFile(metadata: BigIntStats, expectedBytes: number): boolean {
  return metadata.isFile() && !metadata.isSymbolicLink() && metadata.size === BigInt(expectedBytes);
}

/**
 * FILE_INVALID_FILE_ID as an unsigned 64-bit value: what ReFS reports when a file's 128-bit id
 * does not fit the 64-bit field. Every such file carries it, so it identifies none of them.
 */
const WIN32_INVALID_FILE_ID = 0xffff_ffff_ffff_ffffn;

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function readNoFollow(fileSystem: HermesAssetFileSystem, path: string, expectedBytes: number): Buffer {
  if (fileSystem.noFollowFlag !== undefined) {
    const descriptor = fileSystem.open(path, constants.O_RDONLY | fileSystem.noFollowFlag | fileSystem.closeOnExecFlag);
    try {
      const metadata = fileSystem.fstat(descriptor);
      if (!metadata.isFile() || metadata.size !== BigInt(expectedBytes)) {
        throw new Error("Hermes analyzer asset has an unexpected type or size");
      }
      return fileSystem.read(descriptor);
    } finally {
      fileSystem.close(descriptor);
    }
  }
  // No O_NOFOLLOW on this host, so `open` follows a link at the asset's name. Refuse the link
  // by identity instead: the name must be a regular file before the open, the descriptor must
  // be that same file, and the name must still be that same regular file after the read. A link
  // (symlink or junction) swapped in at any point either shows up in an lstat or opens a file
  // with another identity. A filesystem that reports no file identity cannot prove any of this,
  // so it fails closed rather than falling back to a plain read.
  const before = fileSystem.lstat(path);
  if (!isExpectedRegularFile(before, expectedBytes)) {
    throw new Error("Hermes analyzer asset has an unexpected type or size");
  }
  if (before.ino === 0n || before.ino === WIN32_INVALID_FILE_ID) {
    throw new Error("Hermes analyzer asset verification requires a filesystem that reports file identity");
  }
  const descriptor = fileSystem.open(path, constants.O_RDONLY | fileSystem.closeOnExecFlag);
  try {
    const opened = fileSystem.fstat(descriptor);
    if (!isExpectedRegularFile(opened, expectedBytes)) {
      throw new Error("Hermes analyzer asset has an unexpected type or size");
    }
    if (!sameFile(before, opened)) {
      throw new Error("Hermes analyzer asset changed during verification");
    }
    const data = fileSystem.read(descriptor);
    const after = fileSystem.lstat(path);
    if (!isExpectedRegularFile(after, expectedBytes) || !sameFile(opened, after)) {
      throw new Error("Hermes analyzer asset changed during verification");
    }
    return data;
  } finally {
    fileSystem.close(descriptor);
  }
}

export function readVerifiedHermesHostCapabilityAssets(
  assetRoot: string,
  fileSystemOverrides: Partial<HermesAssetFileSystem> = {}
): Map<string, Buffer> {
  const fileSystem: HermesAssetFileSystem = { ...NODE_HERMES_ASSET_FILE_SYSTEM, ...fileSystemOverrides };
  const verified = new Map<string, Buffer>();
  for (const asset of HERMES_HOST_CAPABILITY_ASSET_MANIFEST.assets) {
    const data = readNoFollow(fileSystem, join(assetRoot, asset.name), asset.bytes);
    const digest = createHash("sha256").update(data).digest("hex");
    if (digest !== asset.sha256) {
      throw new Error("Hermes analyzer asset failed its integrity check");
    }
    verified.set(asset.name, data);
  }
  return verified;
}
