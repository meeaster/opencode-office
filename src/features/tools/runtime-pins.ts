import { join } from "node:path";

import { Effect, FileSystem, Result, Schema } from "effect";

import { Lock } from "../../lock-schema.ts";
import type { HostPlatform } from "../../lock-schema.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { decode } from "../../parse.ts";
import { requireRuntimePins } from "../../runtime-policy.ts";
import type { PinnedTool } from "../../schema.ts";

/** This machine's platform as office.lock names it, or undefined where the office installs nothing. */
export function hostPlatform(platform = process.platform, arch = process.arch): HostPlatform | undefined {
  const name = `${platform}-${arch}`;

  return name === "linux-x64" || name === "linux-arm64" || name === "darwin-x64" || name === "darwin-arm64" ? name : undefined;
}

export const wantedPins = requireRuntimePins;

const Applied = Schema.Struct({ pins: Lock });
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

export const writeApplied = Effect.fn("runtimePins.writeApplied")(function* (office: Pick<Office, "state">, pins: Lock) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(office.state, { recursive: true });
  yield* fs.writeFileString(appliedPath(office), `${JSON.stringify({ pins }, null, 2)}\n`);
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

/** A disabled firewall keeps its pin but isn't installed. */
export function changes(office: Office, from: Lock, to: Lock): Array<{ tool: PinnedTool; from: string; to: string }> {
  const tools: Array<PinnedTool> = office.socketFirewall ? ["sfw", "mise"] : ["mise"];
  return tools.flatMap((tool) => (from[tool].version === to[tool].version && from[tool].digest === to[tool].digest ? [] : [{ tool, from: from[tool].version, to: to[tool].version }]));
}

export function describeMove(move: { tool: PinnedTool; from: string; to: string }) {
  return `${move.tool} ${move.from} → ${move.to}`;
}
