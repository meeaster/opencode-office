import { Result, Schema, Struct } from "effect";
import * as v from "valibot";

import { decodeOptions, issueLines, type Parsed } from "./parse.ts";
import { mappingOf, version, Version } from "./schema.ts";

const digestRule = { pattern: /^sha256:[0-9a-f]{64}$/, message: "must be sha256:<64 hex digits>" };

const digest = v.pipe(v.string(), v.regex(digestRule.pattern, digestRule.message));

const Digest = Schema.String.check(Schema.isPattern(digestRule.pattern, { message: digestRule.message }));

/** The machines a host-mode office installs a pinned tool on: Linux and macOS, x64 and arm64, by Node's names. */
const hostPlatforms = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"] as const;

export type HostPlatform = (typeof hostPlatforms)[number];

const platformsMessage = "must map linux-x64, linux-arm64, darwin-x64 and darwin-arm64 to digests";

/**
 * One locked pin: a version and the SHA-256 of what the image downloads (Executor: its image
 * digest). A tool the office also installs on a host-mode office's machine (sfw) adds the SHA-256
 * of each platform's release file.
 */
const lockEntry = v.strictObject({
  version,
  digest,
  platforms: v.optional(v.strictObject({ "linux-x64": digest, "linux-arm64": digest, "darwin-x64": digest, "darwin-arm64": digest }, platformsMessage)),
});

/**
 * One locked pin: a version and the SHA-256 of what the image downloads (Executor: its image
 * digest). A tool the office also installs on a host-mode office's machine (sfw) adds the SHA-256
 * of each platform's release file.
 */
const LockEntry = Schema.Struct({
  version: Version,
  digest: Digest,
  platforms: Schema.optionalKey(mappingOf({ "linux-x64": Digest, "linux-arm64": Digest, "darwin-x64": Digest, "darwin-arm64": Digest }, platformsMessage)),
});

export const lockSchema = v.strictObject({ opencode: lockEntry, claude: lockEntry, codex: lockEntry, executor: lockEntry, mise: lockEntry, sfw: lockEntry });

// Mutable keys: `office pin` builds a lock tool by tool.
export const Lock = Schema.Struct(Struct.map({ opencode: LockEntry, claude: LockEntry, codex: LockEntry, executor: LockEntry, mise: LockEntry, sfw: LockEntry }, Schema.mutableKey));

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
function parseKeyed<T>(section: string, value: unknown, entry: Schema.ConstraintDecoder<T>, keyProblem: (key: string) => string | undefined = () => undefined): Parsed<Map<string, T>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, errors: [`${section}: must be a mapping`] };
  const parsed = new Map<string, T>();
  const errors: string[] = [];

  for (const [key, item] of Object.entries(value)) {
    const result = Schema.decodeUnknownResult(entry, decodeOptions)(item);
    const problem = keyProblem(key);

    if (problem !== undefined) errors.push(`${section}.${key}: ${problem}`);
    else if (Result.isSuccess(result)) parsed.set(key, result.success);
    else errors.push(...issueLines(result.failure.issue, [section, key]));
  }

  return errors.length === 0 ? { ok: true, value: parsed } : { ok: false, errors };
}

/** office.lock's `packages:` section from a parsed document. */
export function parsePackageLock(value: unknown): Parsed<PackageLock> {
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
export function parseToolLock(value: unknown): Parsed<ToolLock> {
  return parseKeyed("tools", value, LockedTool, key => /^[A-Za-z0-9_.-]+:[^\s]+$/.test(key) ? undefined : "must be a backend-qualified tool, such as core:bun");
}
