import { join } from "node:path";
import { Effect, FileSystem, Result, Schema } from "effect";
import { atomicWrite } from "./atomic-write.ts";
import { PackageError } from "@office/core/sdk";
import type { OfficeInfo } from "@office/core/sdk";
import { decode } from "./decode.ts";
import { Asset } from "./assets.ts";
import { officeFailure, readText, typeAt } from "./files.ts";

export const pluginFolder = ".opencode/plugins";
export const copyFolder = ".office/opencode";

const name = /^[a-z0-9][a-z0-9-]*$/;
const receiptFile = `${copyFolder}/copies.json`;

const Parent = Schema.Literals([".opencode", pluginFolder]);
const Receipt = Schema.Struct({
  created: Schema.optionalKey(Schema.Array(Parent)),
  copies: Schema.Array(Schema.String.check(Schema.makeFilter(path => path.startsWith(`${pluginFolder}/`) && name.test(path.slice(pluginFolder.length + 1))))),
});

const isAsset = Schema.is(Asset);

/** A link to a local package's registered server directory, even after deselection. */
export function officeTarget(entry: string, target: string): boolean {
  if (!name.test(entry) || !target.startsWith("../../")) {
    return false;
  }
  const rest = target.slice("../../".length);
  const prefix = `packages/${entry}/`;

  return rest.startsWith(prefix) && isAsset(rest.slice(prefix.length));
}

const copyReceipt = Effect.fnUntraced(function* (office: Pick<OfficeInfo, "dir">) {
  for (const parent of [".office", copyFolder]) {
    const type = yield* typeAt(join(office.dir, parent));

    if (type !== undefined && type !== "Directory") {
      return yield* new PackageError({ message: `cannot use ${receiptFile}: ${parent} is not a real folder` });
    }
  }

  const path = join(office.dir, receiptFile);
  const type = yield* typeAt(path);

  if (type !== undefined && type !== "File") {
    return yield* new PackageError({ message: `${receiptFile} is not a regular file` });
  }

  return { path, present: type !== undefined };
});

export const readCopyReceipt = Effect.fn("opencode.readCopyReceipt")(function* (office: Pick<OfficeInfo, "dir">) {
  const { path, present } = yield* copyReceipt(office);

  if (!present) {
    return { copies: new Set<string>(), created: [] };
  }
  const text = yield* readText(path).pipe(Effect.mapError(error => new PackageError({ message: `cannot read ${receiptFile}: ${error.message}` })));
  const parsed = decode(Schema.fromJsonString(Schema.Unknown), text);

  if (Result.isFailure(parsed)) {
    return yield* new PackageError({ message: `cannot read ${receiptFile}: ${parsed.failure.join("; ")}` });
  }
  const read = decode(Receipt, parsed.success);

  if (Result.isFailure(read)) {
    return yield* new PackageError({ message: `${receiptFile} is not a record of folders in ${pluginFolder}/` });
  }

  return { copies: new Set(read.success.copies.map(path => path.slice(pluginFolder.length + 1))), created: read.success.created ?? [] };
}, officeFailure);

export const readCopies = (office: Pick<OfficeInfo, "dir">) => readCopyReceipt(office).pipe(Effect.map(receipt => receipt.copies));

export const writeCopies = Effect.fn("opencode.writeCopies")(function* (office: Pick<OfficeInfo, "dir">, copies: ReadonlySet<string>, created: ReadonlyArray<typeof Parent.Type>) {
  const { path } = yield* copyReceipt(office);
  const text = `${JSON.stringify({ created, copies: [...copies].sort().map(name => `${pluginFolder}/${name}`) }, null, 2)}\n`;

  yield* atomicWrite(path, text, 0o644);
}, officeFailure);

type Entry = {
  name: string;
  /** The link's target text, for a symlink. */
  target?: string;
  copied: boolean;
  office: boolean;
};

/** Each entry of the root's plugin folder, read without following links. A missing folder has none. */
export const entries = Effect.fn("opencode.entries")(function* (office: Pick<OfficeInfo, "dir">, copies: ReadonlySet<string>) {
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
const entry = Effect.fn("opencode.entry")(function* (office: Pick<OfficeInfo, "dir">, entryName: string, copies: ReadonlySet<string>) {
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
export const officeEntries = Effect.fn("opencode.officeEntries")(function* (office: Pick<OfficeInfo, "dir">) {
  const copies = yield* readCopies(office);
  const names = [...copies];

  for (const item of yield* entries(office, copies)) {
    if (!item.copied && item.office) {
      names.push(item.name);
    }
  }

  return names.sort().map(name => `${pluginFolder}/${name}`);
});
