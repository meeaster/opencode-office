import { join } from "node:path";

import { Effect, FileSystem, Result, Schema } from "effect";


import { Lock } from "../../lock-schema.ts";
import type { HostPlatform } from "../../lock-schema.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { decode } from "../../parse.ts";
import { pinnedTools, Version } from "../../schema.ts";
import type { PinnedTool } from "../../schema.ts";
import { compareVersions, defaultPins, lockFile, readLock } from "../../versions.ts";
import type { Pin } from "../../versions.ts";

/** The tools `office up` applies: Executor, and sfw while Socket Firewall is on, which `office up` installs on the machine. */
export function toolsFor(office: Office): Array<PinnedTool> {
  return office.socketFirewall ? ["executor", "sfw"] : ["executor"];
}

/** The version office.yaml asks for: its pin, else the tool's default. */
export function wantedVersion(office: Office, tool: PinnedTool): string {
  return office.tools.runtimes[tool].version ?? defaultPins[tool].version;
}

/** This machine's platform as office.lock names it, or undefined where the office installs nothing. */
export function hostPlatform(platform = process.platform, arch = process.arch): HostPlatform | undefined {
  const name = `${platform}-${arch}`;

  return name === "linux-x64" || name === "linux-arm64" || name === "darwin-x64" || name === "darwin-arm64" ? name : undefined;
}

/**
 * The pins office.yaml asks for, verified by office.lock. An office.yaml that pins no versions runs
 * the tool's defaults. Fails, naming `office pin`, when the lock is missing or doesn't match.
 */
export const wantedPins = Effect.fn("runtimePins.wantedPins")(function* (office: Office) {
  if (!office.tools.pinsVersions) {
    return defaultPins;
  }

  const lock = yield* readLock(office.dir);

  if (lock === undefined) {
    const present = yield* FileSystem.FileSystem.use(fs => fs.exists(join(office.dir, lockFile))).pipe(Effect.orElseSucceed(() => false));

    return yield* new OfficeError({ message: `office.yaml pins versions but ${present ? `${lockFile} holds no runtime pins` : `there is no ${lockFile}`}: run office pin` });
  }

  const stale = pinnedTools.filter((tool) => lock[tool].version !== wantedVersion(office, tool));

  if (stale.length > 0) {
    return yield* new OfficeError({ message: `${lockFile} doesn't match office.yaml for ${stale.map((tool) => `${tool} (${lock[tool].version}, office.yaml ${wantedVersion(office, tool)})`).join(", ")}: run office pin` });
  }

  return lock;
});

/** What `office up` last applied, and the highest OpenCode and Executor this office has run. */
const Applied = Schema.Struct({
  pins: Lock,
  highest: Schema.Struct({ opencode: Version, executor: Version }),
  // Read and never used: nothing writes it now, but a state folder may still hold it.
  refreshed: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d{4}-(?:0[1-9]|1[0-2])-(?:[12]\d|0[1-9]|3[01])[T ](?:0\d|1\d|2[0-3])(?::[0-5]\d){2}(?:\.\d{1,9})?(?:Z| ?[+-](?:0\d|1\d|2[0-3])(?::?[0-5]\d)?)$/u, { expected: "an ISO timestamp" }))),
});

export type Applied = typeof Applied.Type;

function appliedPath(office: Pick<Office, "state">): string {
  return join(office.state, "applied.json");
}

export const readApplied = Effect.fn("runtimePins.readApplied")(function* (office: Pick<Office, "state">) {
  const fs = yield* FileSystem.FileSystem;
  const path = appliedPath(office);
  const text = yield* fs.readFileString(path).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

  if (text === undefined) {
    return undefined;
  }

  const data = decode(Schema.fromJsonString(Schema.Unknown), text);

  if (Result.isFailure(data)) {
    return yield* new OfficeError({ message: `${path} is not valid: it is not JSON` });
  }
  const result = decode(Applied, data.success);

  if (Result.isFailure(result)) {
    return yield* new OfficeError({ message: `${path} is not valid: ${result.failure.join("; ")}` });
  }

  return result.success;
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

/** Records `pins` as what `office up` applied, keeping the highest OpenCode and Executor ever applied. */
export const writeApplied = Effect.fn("runtimePins.writeApplied")(function* (office: Pick<Office, "state">, pins: Lock) {
  const fs = yield* FileSystem.FileSystem;
  const before = yield* readApplied(office);

  const higher = (tool: "opencode" | "executor") => {
    const previous = before?.highest[tool];

    return previous !== undefined && compareVersions(previous, pins[tool].version) > 0 ? previous : pins[tool].version;
  };

  yield* fs.makeDirectory(office.state, { recursive: true });
  yield* fs.writeFileString(appliedPath(office), `${JSON.stringify({ pins, highest: { opencode: higher("opencode"), executor: higher("executor") } }, null, 2)}\n`);
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

/** The tools whose applied pin differs from the wanted one, among those `office up --upgrade` moves: what `office up` applies, and the mise the shared tools run. */
export function changes(office: Office, from: Lock, to: Lock): Array<{ tool: PinnedTool; from: string; to: string }> {
  return [...toolsFor(office), "mise" as const].flatMap((tool) => (from[tool].version === to[tool].version && from[tool].digest === to[tool].digest ? [] : [{ tool, from: from[tool].version, to: to[tool].version }]));
}

export function executorImage(pin: Pin): string {
  return `ghcr.io/usefulsoftwareco/executor-selfhost:${pin.version}@${pin.digest}`;
}

/** A move as `office up` and `office check` show it, naming a downgrade `office up --upgrade` refuses. */
export const describeMove = Effect.fn("runtimePins.describeMove")(function* (office: Office, move: { tool: PinnedTool; from: string; to: string }) {
  const highest = (yield* readApplied(office))?.highest;
  const ceiling = move.tool === "executor" ? highest?.executor : undefined;
  const refused = ceiling !== undefined && compareVersions(move.to, ceiling) < 0;

  return `${move.tool} ${move.from} → ${move.to}${refused ? ` (refused: older than the ${ceiling} this office has run)` : ""}`;
});
