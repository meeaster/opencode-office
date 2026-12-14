// The office's machine-wide mise file, machine.mise.toml at the office root: the owner's tools and
// mise settings for every folder on the machine. It is native mise TOML, read here as mise reads it.
// Two of its lines are the office's bootstrap: pnpm, which the launcher installs the office with,
// and Socket Firewall, which screens every download after it.
import { join } from "node:path";
import { Effect, FileSystem, Result, Schema } from "effect";
import { Toml } from "effect/encoding";

import { OfficeError } from "./office-error.ts";
import { decode, openDecodeOptions } from "./parse.ts";

export const machineFile = "machine.mise.toml";

/**
 * Socket Firewall's key in the machine file. mise installs it from SocketDev's GitHub releases,
 * checking the asset against the SHA-256 GitHub reports and its GitHub artifact attestation.
 */
export const sfwTool = "github:SocketDev/sfw-free";

/** The program that release installs. */
export const sfwCommand = "sfw-free";

const MachineTools = Schema.Struct({ tools: Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))) });

/** The machine file's text and its [tools] entries. */
export type MachineTools = { text: string; tools: Readonly<Record<string, unknown>> };

/** The machine file of the office at `dir`, or undefined when it has none; fails with why it can't be read, without naming the file. */
export const readMachineFile = Effect.fn("machineFile.read")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(join(dir, machineFile)).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
    Effect.mapError(error => new OfficeError({ message: error.message })),
  );

  if (bytes === undefined) {
    return undefined;
  }
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  const document = Toml.parse(text);

  if (Result.isFailure(document)) {
    return yield* new OfficeError({ message: document.failure.message });
  }
  const read = decode(MachineTools, document.success, openDecodeOptions);

  if (Result.isFailure(read)) {
    return yield* new OfficeError({ message: "its [tools] isn't a table" });
  }

  return { text, tools: read.success.tools } satisfies MachineTools;
});

/** One exact version as mise writes one: no range, prefix (`prefix:`), `latest`, `lts` or ref. */
export const exactVersion = /^v?\d[0-9A-Za-z._+-]*$/;

/** How many dotted parts a version's release number has: 2 for 1.4, 3 for v1.4.4-rc.1. */
export function releaseParts(version: string): number {
  return version.replace(/^v/, "").split(/[-+]/)[0].split(".").length;
}

/** The version a [tools] entry gives: `key = "1.2.3"` or `key = { version = "1.2.3", … }`. */
export function entryVersion(entry: unknown): string | undefined {
  if (typeof entry === "string") {
    return entry;
  }

  return typeof entry === "object" && entry !== null && "version" in entry && typeof entry.version === "string" ? entry.version : undefined;
}

/** Whether the machine file turns Socket Firewall on: it has the sfw line. */
export const socketFirewallOn = (machine: MachineTools | undefined) => machine !== undefined && Object.hasOwn(machine.tools, sfwTool);