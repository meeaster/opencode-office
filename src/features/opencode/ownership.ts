import { join } from "node:path";
import { Effect, FileSystem, Result, Schema } from "effect";
import { atomicWrite } from "../../lib/atomic-write.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { decode } from "../../parse.ts";
import { Asset } from "./assets.ts";
import { officeFailure, readText, typeAt } from "./files.ts";

export const pluginFolder = ".opencode/plugins";
export const copyFolder = ".office/opencode";

const name = /^[a-z0-9][a-z0-9-]*$/;
const receiptFile = `${copyFolder}/copies.json`;

const Receipt = Schema.Struct({
  copies: Schema.Array(Schema.String.check(Schema.makeFilter(path => path.startsWith(`${pluginFolder}/`) && name.test(path.slice(pluginFolder.length + 1))))),
});

const isAsset = Schema.is(Asset);

/** Office's plugin clones, linked from the root's `.opencode/plugins/<name>`. */
export const cloneFolder = ".office/plugins";

/** A link to a clone or to a local package's registered server directory, even after deselection. */
export function officeTarget(entry: string, target: string): boolean {
  if (!name.test(entry) || !target.startsWith("../../")) {
    return false;
  }
  const rest = target.slice("../../".length);

  if (rest === `${cloneFolder}/${entry}`) {
    return true;
  }

  const prefix = `packages/${entry}/`;

  return rest.startsWith(prefix) && isAsset(rest.slice(prefix.length));
}

const copyReceipt = Effect.fnUntraced(function* (office: Office) {
  for (const parent of [".office", copyFolder]) {
    const type = yield* typeAt(join(office.dir, parent));

    if (type !== undefined && type !== "Directory") {
      return yield* new OfficeError({ message: `cannot use ${receiptFile}: ${parent} is not a real folder` });
    }
  }

  const path = join(office.dir, receiptFile);
  const type = yield* typeAt(path);

  if (type !== undefined && type !== "File") {
    return yield* new OfficeError({ message: `${receiptFile} is not a regular file` });
  }

  return { path, present: type !== undefined };
});

export const readCopies = Effect.fn("opencode.readCopies")(function* (office: Office) {
  const { path, present } = yield* copyReceipt(office);

  if (!present) {
    return new Set<string>();
  }
  const text = yield* readText(path).pipe(Effect.mapError(error => new OfficeError({ message: `cannot read ${receiptFile}: ${error.message}` })));
  const parsed = decode(Schema.fromJsonString(Schema.Unknown), text);

  if (Result.isFailure(parsed)) {
    return yield* new OfficeError({ message: `cannot read ${receiptFile}: ${parsed.failure.join("; ")}` });
  }
  const read = decode(Receipt, parsed.success);

  if (Result.isFailure(read)) {
    return yield* new OfficeError({ message: `${receiptFile} is not a record of folders in ${pluginFolder}/` });
  }

  return new Set(read.success.copies.map(path => path.slice(pluginFolder.length + 1)));
}, officeFailure);

export const writeCopies = Effect.fn("opencode.writeCopies")(function* (office: Office, copies: ReadonlySet<string>) {
  const { path } = yield* copyReceipt(office);
  const text = `${JSON.stringify({ copies: [...copies].sort().map(name => `${pluginFolder}/${name}`) }, null, 2)}\n`;

  yield* atomicWrite(path, text, 0o644);
}, officeFailure);

export type Entry = {
  name: string;
  /** The link's target text, for a symlink. */
  target?: string;
  copied: boolean;
  office: boolean;
};

/** Each entry of the root's plugin folder, read without following links. A missing folder has none. */
export const entries = Effect.fn("opencode.entries")(function* (office: Office, known?: ReadonlySet<string>) {
  const copies = known ?? (yield* readCopies(office));
  const folder = join(office.dir, pluginFolder);

  if ((yield* typeAt(join(office.dir, ".opencode"))) !== "Directory") {
    return [];
  }

  if ((yield* typeAt(folder)) !== "Directory") {
    return [];
  }
  const found: Array<Entry> = [];

  for (const item of yield* (yield* FileSystem.FileSystem).readDirectory(folder)) {
    const each = yield* entry(office, item, copies);

    if (each !== undefined) {
      found.push(each);
    }
  }

  return found;
}, officeFailure);

/** The entry at `.opencode/plugins/<name>` as `entries` would describe it, or undefined when nothing is there. */
export const entry = Effect.fn("opencode.entry")(function* (office: Office, entryName: string, known?: ReadonlySet<string>) {
  const copies = known ?? (yield* readCopies(office));

  if ((yield* typeAt(join(office.dir, ".opencode"))) !== "Directory") {
    return;
  }

  if ((yield* typeAt(join(office.dir, pluginFolder))) !== "Directory") {
    return;
  }
  const path = join(office.dir, pluginFolder, entryName);
  const type = yield* typeAt(path);

  if (type === undefined) {
    return undefined;
  }
  const target = type === "SymbolicLink" ? yield* (yield* FileSystem.FileSystem).readLink(path) : undefined;
  const copied = copies.has(entryName);

  return { name: entryName, target, copied, office: copied || (target !== undefined && officeTarget(entryName, target)) } satisfies Entry;
}, officeFailure);

/** Office's entries in the root's plugin folder, as office-relative paths. */
export const officeEntries = Effect.fn("opencode.officeEntries")(function* (office: Office) {
  const copies = yield* readCopies(office);
  const names = [...copies];

  for (const item of yield* entries(office, copies)) {
    if (!item.copied && item.office) {
      names.push(item.name);
    }
  }

  return names.sort().map(name => `${pluginFolder}/${name}`);
});
