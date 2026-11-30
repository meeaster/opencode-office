// The last collection of each package's typed OpenCode registration, for readers that run no
// package code. Delivery ownership is tracked separately.
import { join } from "node:path";
import { Effect, Result, Schema } from "effect";
import { OfficeError, type Office } from "../../office.ts";
import { decode } from "../../parse.ts";
import { keysAre, Name } from "../../schema.ts";
import { atomicWrite } from "../../lib/atomic-write.ts";
import { plain } from "../../lib/plain.ts";
import { AssetPaths } from "./assets.ts";
import { officeFailure, readText, typeAt } from "./files.ts";

const file = ".office/resolved/opencode-assets.json";

const Declaration = Schema.Union([
  Schema.Struct({ state: Schema.Literal("unavailable") }),
  Schema.Struct({ state: Schema.Literal("declared"), binding: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)), paths: AssetPaths }),
]);

const Declarations = Schema.Record(Schema.String, Declaration).check(keysAre(Name));

export type Declaration = typeof Declaration.Type;

const storePath = Effect.fnUntraced(function* (office: Office) {
  for (const parent of [".office", ".office/resolved"]) {
    const type = yield* typeAt(join(office.dir, parent));

    if (type !== undefined && type !== "Directory") return yield* new OfficeError({ message: "cannot read OpenCode registrations through a redirected .office directory" });
  }

  const path = join(office.dir, file);
  const type = yield* typeAt(path);

  if (type !== undefined && type !== "File") return yield* new OfficeError({ message: `${file} is not a regular file` });

  return { path, present: type !== undefined };
});

/** Last collection, for observation only. */
export const readDeclarations = Effect.fn("opencode.readDeclarations")(function* (office: Office) {
  const { path, present } = yield* storePath(office);

  if (!present) return new Map<string, Declaration>();
  const text = yield* readText(path).pipe(Effect.orElseSucceed(() => undefined));
  let parsed: unknown;

  try {
    parsed = text === undefined ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
  }

  const read = decode(Declarations, parsed);

  if (Result.isFailure(read)) return yield* new OfficeError({ message: "invalid recorded OpenCode registration; run office sync --packages" });

  return new Map(Object.entries(read.success));
}, officeFailure);

/** Records this collection, replacing the last one. */
export const writeDeclarations = Effect.fn("opencode.writeDeclarations")(function* (office: Office, collected: Map<string, Declaration>) {
  const { path, present } = yield* storePath(office);
  const text = `${JSON.stringify(Object.fromEntries([...collected].sort(([a], [b]) => a.localeCompare(b))), null, 2)}\n`;

  const current = present ? yield* readText(path) : undefined;

  if (current !== text && (present || collected.size > 0)) yield* plain(() => atomicWrite(path, text, 0o644));
}, officeFailure);
