// Packages' OpenCode config entries: merged into one document for this machine, which the managed
// server's launch passes in OPENCODE_CONFIG_CONTENT. The owner's own config file wins a key.
import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import type { Schema } from "effect";
import { PackageError } from "@office/core/sdk";
import type { Entry } from "@office/core/sdk";
import type { ConfigEntry } from "./handles.ts";

/** The merged document in the opencode package's machine folder; there only while some entry is kept. */
export const serverConfigFile = (machineData: string) => join(machineData, "config.json");

const ownerFiles = [".opencode/opencode.jsonc", ".opencode/opencode.json"];

// OpenCode reads these whole from the highest-priority document that sets them, and the merged document ranks above
// the office's files, so an entry beneath one would replace the owner's whole block: there the owner's block wins whole.
const wholeBlocks = new Set(["experimental"]);

const isObject = (value: Schema.Json): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `value` has a JSON value's shape; any number counts, as Bun.JSONC.parse reads `1e400` as Infinity. */
function isJson(value: unknown): value is Schema.Json {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return true;
  }

  if (Array.isArray(value)) {
    return value.every(isJson);
  }

  return typeof value === "object" && Object.values(value).every(isJson);
}

/** `text` parsed as JSONC; throws for text that isn't. */
function parseJsonc(text: string): Schema.Json {
  const parsed: unknown = Bun.JSONC.parse(text);

  if (!isJson(parsed)) {
    throw new Error("not a JSON value");
  }

  return parsed;
}

/** Whether `document` sets something `path` would override: a value at it or beneath it, or a non-object above it. */
function sets(document: Schema.Json, path: ReadonlyArray<string>): boolean {
  let at = document;

  for (const part of path) {
    if (!isObject(at)) {
      return false;
    }
    if (!Object.hasOwn(at, part)) {
      return false;
    }
    at = at[part];
    if (!isObject(at)) {
      return true;
    }
  }

  return true;
}

/** The owner's config files that exist in the office's `.opencode/`, parsed. */
const ownerDocuments = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const documents: Array<{ file: string; document: Schema.Json }> = [];

  for (const file of ownerFiles) {
    const text = yield* fs.readFileString(join(dir, file)).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

    if (text === undefined) {
      continue;
    }
    const document = yield* Effect.try({ try: () => parseJsonc(text), catch: () => new PackageError({ message: `${file} isn't valid JSONC; fix it before office sync` }) });

    documents.push({ file, document });
  }

  return documents;
});

/**
 * The document that sets each value at its path. No path lies inside another; Object.fromEntries defines every key as
 * its own property, so a key such as toString or __proto__ is an ordinary JSON key.
 */
function nest(entries: ReadonlyArray<readonly [ReadonlyArray<string>, Schema.Json]>): Schema.JsonObject {
  return Object.fromEntries(Map.groupBy(entries, ([path]) => path[0]).entries().map(([key, group]) => {
    const leaf = group.find(([path]) => path.length === 1);

    return [key, leaf === undefined ? nest(group.map(([path, value]) => [path.slice(1), value])) : leaf[1]];
  }));
}

/** The value at `path` in `document`, or undefined. */
function valueAt(document: Schema.Json, path: ReadonlyArray<string>): Schema.Json | undefined {
  let at: Schema.Json | undefined = document;

  for (const part of path) {
    at = at !== undefined && isObject(at) && Object.hasOwn(at, part) ? at[part] : undefined;
  }

  return at;
}

/** An entry the owner's file overrides: `block` is the whole block that file sets, when OpenCode reads the key's block whole. */
export type LeftOut = { readonly entry: Entry<ConfigEntry>; readonly file: string; readonly block: string | undefined };

/**
 * The document the entries make, without those the owner's own file sets, and the ones left out; one the owner's file
 * sets to the same value is left out quietly. Two entries where one key lies inside the other fail, naming both.
 */
export const mergedConfig = Effect.fnUntraced(function* (dir: string, entries: ReadonlyArray<Entry<ConfigEntry>>) {
  if (entries.length === 0) {
    return { text: undefined, leftOut: [] as Array<LeftOut> };
  }
  const owners = yield* ownerDocuments(dir);
  const leftOut: Array<LeftOut> = [];
  const kept: Array<Entry<ConfigEntry>> = [];

  const valueOf = (entry: Entry<ConfigEntry>) => "path" in entry.value ? join(dir, entry.value.path) : entry.value.value;

  for (const entry of entries) {
    const path = entry.value.key.split(".");
    const block = wholeBlocks.has(path[0]) ? path[0] : undefined;
    const owner = owners.find(({ document }) => sets(document, block === undefined ? path : [block]));

    if (owner === undefined) {
      kept.push(entry);
    } else if (!Bun.deepEquals(valueAt(owner.document, path), valueOf(entry))) {
      leftOut.push({ entry, file: owner.file, block: path.length === 1 ? undefined : block });
    }
  }

  for (const [index, entry] of entries.entries()) {
    for (const other of entries.slice(index + 1)) {
      const [a, b] = [entry.value.key, other.value.key];

      if (b.startsWith(`${a}.`) || a.startsWith(`${b}.`)) {
        return yield* new PackageError({ message: `opencode.config: ${a} from the ${entry.owner} package and ${b} from the ${other.owner} package overlap; one key may not hold the other` });
      }
    }
  }

  const document = nest(kept.map(entry => [entry.value.key.split("."), valueOf(entry)]));

  return { text: kept.length === 0 ? undefined : `${JSON.stringify(document, null, 2)}\n`, leftOut };
});

/** What the managed server's config file holds now; undefined when there is none. */
export const writtenConfig = Effect.fnUntraced(function* (machineData: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.readFileString(serverConfigFile(machineData)).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
});

/** Writes the merged document, or removes the file when no entry is kept. */
export const writeConfig = Effect.fnUntraced(function* (machineData: string, text: string | undefined) {
  const fs = yield* FileSystem.FileSystem;
  const file = serverConfigFile(machineData);

  if (text === undefined) {
    return yield* fs.remove(file, { force: true });
  }
  if ((yield* writtenConfig(machineData)) === text) {
    return;
  }

  yield* fs.makeDirectory(machineData, { recursive: true });
  yield* fs.writeFileString(`${file}.tmp`, text, { mode: 0o600 });
  yield* fs.rename(`${file}.tmp`, file);
});
