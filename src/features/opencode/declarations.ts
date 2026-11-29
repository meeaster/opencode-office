// The last collection of each package's typed OpenCode registration, for readers that run no
// package code. Delivery ownership is tracked separately.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { OfficeError, type Office } from "../../office.ts";
import { decode } from "../../parse.ts";
import { keysAre, Name } from "../../schema.ts";
import { atomicWrite } from "../../lib/atomic-write.ts";
import { AssetPaths } from "./assets.ts";

const file = ".office/resolved/opencode-assets.json";

const Declaration = Schema.Union([
  Schema.Struct({ state: Schema.Literal("unavailable") }),
  Schema.Struct({ state: Schema.Literal("declared"), binding: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)), paths: AssetPaths }),
]);

const Declarations = Schema.Record(Schema.String, Declaration).check(keysAre(Name));

export type Declaration = typeof Declaration.Type;

function storePath(office: Office) {
  for (const parent of [".office", ".office/resolved"]) {
    const info = lstatSync(join(office.dir, parent), { throwIfNoEntry: false });

    if (info && !info.isDirectory()) throw new OfficeError("cannot read OpenCode registrations through a redirected .office directory");
  }

  const path = join(office.dir, file);
  const info = lstatSync(path, { throwIfNoEntry: false });

  if (info && !info.isFile()) throw new OfficeError(`${file} is not a regular file`);

  return { path, present: info !== undefined };
}

/** Last collection, for observation only. */
export function readDeclarations(office: Office): Map<string, Declaration> {
  const { path, present } = storePath(office);

  if (!present) return new Map();
  let parsed: unknown;

  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    parsed = undefined;
  }

  const read = decode(Declarations, parsed);

  if (!read.ok) throw new OfficeError("invalid recorded OpenCode registration; run office sync --packages");

  return new Map(Object.entries(read.value));
}

/** Records this collection, replacing the last one. */
export function writeDeclarations(office: Office, collected: Map<string, Declaration>): void {
  const { path, present } = storePath(office);
  const text = `${JSON.stringify(Object.fromEntries([...collected].sort(([a], [b]) => a.localeCompare(b))), null, 2)}\n`;

  const current = present ? readFileSync(path, "utf8") : undefined;

  if (current !== text && (present || collected.size > 0)) atomicWrite(path, text, 0o644);
}
