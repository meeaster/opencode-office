import { Result, Schema, Struct } from "effect";

import { decodeOptions, issueLines } from "./parse.ts";
import { mappingOf, Version } from "./schema.ts";

const Digest = Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/, { message: "must be sha256:<64 hex digits>" }));

/** The machines an office installs a pinned tool on: Linux and macOS, x64 and arm64, by Node's names. */
const hostPlatforms = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"] as const;

export type HostPlatform = (typeof hostPlatforms)[number];

const platformsMessage = "must map linux-x64, linux-arm64, darwin-x64 and darwin-arm64 to digests";

/**
 * One locked pin: a version and the SHA-256 of its linux-x64 release file (Executor: the digest of
 * the image `office up` runs). A tool `office up` installs on the machine (sfw) adds the SHA-256 of
 * each platform's release file, which the install verifies.
 */
const LockEntry = Schema.Struct({
  version: Version,
  digest: Digest,
  platforms: Schema.optionalKey(mappingOf({ "linux-x64": Digest, "linux-arm64": Digest, "darwin-x64": Digest, "darwin-arm64": Digest }, platformsMessage)),
});

// Mutable keys: `office pin` builds a lock tool by tool.
export const Lock = Schema.Struct(Struct.map({ opencode: LockEntry, executor: LockEntry, mise: LockEntry, sfw: LockEntry }, Schema.mutableKey));

export type Lock = typeof Lock.Type;

/** A Git package as office.lock locks it: the source office.yaml selected, and the full commit its ref resolved to. */
const LockedPackage = Schema.Struct({
  repo: Schema.String,
  path: Schema.String,
  ref: Schema.String,
  commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/, { message: "must be a full 40-character commit SHA" })),
});

export type LockedPackage = typeof LockedPackage.Type;

/** office.lock's `packages:` section, keyed by package name. */
export type PackageLock = Map<string, LockedPackage>;

/**
 * A section of office.lock keyed by name, validated entry by entry into a Map, so a key such as
 * `constructor`, a valid package name and path, is an ordinary entry.
 */
function parseKeyed<T>(section: string, value: unknown, entry: Schema.ConstraintDecoder<T>, keyProblem: (key: string) => string | undefined = () => undefined): Result.Result<Map<string, T>, Array<string>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return Result.fail([`${section}: must be a mapping`]);
  }
  const parsed = new Map<string, T>();
  const errors: Array<string> = [];

  for (const [key, item] of Object.entries(value)) {
    const result = Schema.decodeUnknownResult(entry, decodeOptions)(item);
    const problem = keyProblem(key);

    if (problem !== undefined) {
      errors.push(`${section}.${key}: ${problem}`);
    } else if (Result.isSuccess(result)) {
      parsed.set(key, result.success);
    } else {
      errors.push(...issueLines(result.failure.issue, [section, key]));
    }
  }

  return errors.length === 0 ? Result.succeed(parsed) : Result.fail(errors);
}

/** office.lock's `packages:` section from a parsed document. */
export function parsePackageLock(value: unknown): Result.Result<PackageLock, Array<string>> {
  return parseKeyed("packages", value, LockedPackage);
}

/**
 * A mise-managed tool's desired release as office.lock records it, keyed by its backend-qualified
 * name: the exact version selected. Its artifact is verified by mise itself when it installs.
 */
const LockedTool = Schema.Struct({
  version: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/, { message: "must be an exact version" })),
});

export type LockedTool = typeof LockedTool.Type;

/** office.lock's `tools:` section, keyed by canonical backend-qualified tool. */
export type ToolLock = Map<string, LockedTool>;

/** office.lock's `tools:` section from a parsed document. */
export function parseToolLock(value: unknown): Result.Result<ToolLock, Array<string>> {
  return parseKeyed("tools", value, LockedTool, key => /^[A-Za-z0-9_.-]+:[^\s]+$/.test(key) ? undefined : "must be a backend-qualified tool, such as core:bun");
}
