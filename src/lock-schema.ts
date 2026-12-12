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
export const LockEntry = Schema.Struct({
  version: Version,
  digest: Digest,
  policy: Schema.optionalKey(Digest),
  platforms: Schema.optionalKey(mappingOf({ "linux-x64": Digest, "linux-arm64": Digest, "darwin-x64": Digest, "darwin-arm64": Digest }, platformsMessage)),
});

// Mutable keys: `office pin` builds a lock tool by tool.
export const Lock = Schema.Struct(Struct.map({ executor: LockEntry, mise: LockEntry, sfw: LockEntry }, Schema.mutableKey));

export type Lock = typeof Lock.Type;

/**
 * A mise-managed tool's desired release as office.lock records it, keyed by its backend-qualified
 * name: the exact version selected. Its artifact is verified by mise itself when it installs.
 */
const LockedTool = Schema.Struct({
  version: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/, { message: "must be an exact version" })),
  policy: Schema.optionalKey(Digest),
});

export type LockedTool = typeof LockedTool.Type;

/** office.lock's `tools:` section, keyed by canonical backend-qualified tool. */
export type ToolLock = Map<string, LockedTool>;

/** office.lock's `tools:` section from a parsed document. */
export function parseToolLock(value: unknown): Result.Result<ToolLock, Array<string>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return Result.fail(["tools: must be a mapping"]);
  }
  const parsed: ToolLock = new Map();
  const errors: Array<string> = [];

  for (const [key, item] of Object.entries(value)) {
    if (!/^[A-Za-z0-9_.-]+:[^\s]+$/.test(key)) {
      errors.push(`tools.${key}: must be a backend-qualified tool, such as core:bun`);
      continue;
    }
    const result = Schema.decodeUnknownResult(LockedTool, decodeOptions)(item);

    if (Result.isSuccess(result)) {
      parsed.set(key, result.success);
    } else {
      errors.push(...issueLines(result.failure.issue, ["tools", key]));
    }
  }

  return errors.length === 0 ? Result.succeed(parsed) : Result.fail(errors);
}
