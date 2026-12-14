// Provided secrets a package's services read as files (`service: true`). `office up` decrypts each
// into a mode-600 file of its own in the secrets package's machine folder, `service/<package>/`,
// before any service changes. A file's name carries a digest of its value keyed by this machine,
// so a new value is a new path, the package's compose file changes, and Compose recreates the
// container. `office down` deletes the files: the plaintext exists only while the office is up.
import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { Effect, FileSystem, Option, Redacted } from "effect";
import { PackageError } from "@office/core/sdk";
import { serviceVariable } from "./handles.ts";
import { atomicWrite, storedNames, storedValue } from "./store.ts";
import type { Tools } from "./store.ts";

/** A service secret's name and value, decrypted. */
export type ServiceValue = { readonly name: string; readonly value: Redacted.Redacted<string> };

/** The folder of the service secrets' files, in the secrets package's machine folder. */
export function serviceFolder(machineData: string): string {
  return join(machineData, "service");
}

/** The key the files' names are digested with, which never leaves this machine. */
const keyFile = ".key";

const failed = (error: { readonly message: string }) => new PackageError({ message: error.message });

/**
 * The values `names` of `owner`, from the office-relative SOPS `file`; each must be stored there.
 * Fails naming the command that provides a missing one, never a value.
 */
export const readServiceValues = Effect.fn("secrets.readServiceValues")(function* (dir: string, owner: string, file: string, names: ReadonlyArray<string>, tools: Tools) {
  const held = Option.getOrElse(yield* storedNames(dir, file), (): ReadonlyArray<string> => []);
  const missing = names.filter(name => !held.includes(name));

  if (missing.length > 0) {
    return yield* new PackageError({ message: `package ${owner}'s service secret ${missing.join(", ")} is not provided, so its services can't start; run: office secrets set ${owner} ${missing[0]}` });
  }

  return yield* Effect.forEach(names, name => storedValue(dir, file, name, tools).pipe(Effect.map(value => ({ name, value }) satisfies ServiceValue)));
});

/** A folder of mode 700, made when missing. */
const privateFolder = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(path, { recursive: true, mode: 0o700 });
  yield* fs.chmod(path, 0o700);
});

/** This machine's digest key, made once. */
const digestKey = Effect.fnUntraced(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(folder, keyFile);

  if (!(yield* fs.exists(path))) {
    yield* atomicWrite(path, randomBytes(32).toString("hex"));
  }

  return yield* fs.readFileString(path);
});

/**
 * Writes `owner`'s `values` to files of their own and removes the owner's other files. Succeeds
 * with each value's compose variable and its file's path; with no values, the owner's folder goes.
 */
export const writeServiceFiles = Effect.fn("secrets.writeServiceFiles")(function* (machineData: string, owner: string, values: ReadonlyArray<ServiceValue>) {
  const fs = yield* FileSystem.FileSystem;
  const root = serviceFolder(machineData);
  const folder = join(root, owner);
  const paths: Record<string, string> = {};

  if (values.length === 0) {
    yield* fs.remove(folder, { recursive: true, force: true });

    return paths;
  }

  yield* privateFolder(root);
  const key = yield* digestKey(root);

  yield* privateFolder(folder);

  for (const { name, value } of values) {
    const digest = createHmac("sha256", key).update(name).update("\0").update(Redacted.value(value)).digest("hex").slice(0, 16);
    const path = join(folder, `${name}.${digest}`);

    if (!(yield* fs.exists(path))) {
      yield* atomicWrite(path, Redacted.value(value));
    }

    paths[serviceVariable(name)] = path;
  }

  const current = new Set(Object.values(paths).map(path => path.slice(folder.length + 1)));

  for (const file of yield* fs.readDirectory(folder)) {
    if (!current.has(file)) {
      yield* fs.remove(join(folder, file), { recursive: true, force: true });
    }
  }

  return paths;
}, Effect.catchTag("PlatformError", error => Effect.fail(failed(error))));

/** Removes the files of every owner outside `keep`; with no `keep`, every owner's. */
export const removeServiceFiles = Effect.fn("secrets.removeServiceFiles")(function* (machineData: string, keep: ReadonlySet<string> = new Set()) {
  const fs = yield* FileSystem.FileSystem;
  const root = serviceFolder(machineData);

  if (!(yield* fs.exists(root))) {
    return;
  }

  for (const entry of yield* fs.readDirectoryEntries(root)) {
    if (entry.type === "Directory" && !keep.has(entry.name)) {
      yield* fs.remove(join(root, entry.name), { recursive: true, force: true });
    }
  }
}, Effect.catchTag("PlatformError", error => Effect.fail(failed(error))));