// SOPS runs only on the host. Plaintext travels over stdin/stdout, never command arguments.
import { randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { Effect, FileSystem, Option, Redacted, Result, Schema, Stream } from "effect";
import type { SchemaAST } from "effect";
import { ChildProcess } from "effect/process";
import { PackageError } from "@office/core/sdk";

/** Where an office is: its folder, and its state folder on this machine. */
export type Place = { readonly dir: string; readonly state: string };

/** The host programs a secrets operation runs: SOPS, and the age identity it decrypts with. */
export type Tools = { readonly sops: string; readonly identity: string };

/** The environment that selects the age identity, as SOPS reads it. */
export type IdentityEnvironment = { readonly explicit: string | undefined; readonly xdgConfigHome: string | undefined; readonly home: string };

/** The age identity SOPS uses: SOPS_AGE_KEY_FILE, else the standard keys.txt. */
export function identityFile({ explicit, xdgConfigHome, home }: IdentityEnvironment): string {
  return explicit ?? join(xdgConfigHome ?? join(home, ".config"), "sops/age/keys.txt");
}

const within = (folder: string, path: string) => {
  const location = relative(folder, resolve(path));

  return !location.startsWith("..") && !isAbsolute(location);
};

/** The age identity `file`, absolute, refused inside the office or its state, which are mounted into OpenCode. */
export const requireHostIdentity = Effect.fn("secrets.requireHostIdentity")(function* (place: Place, file: string) {
  const key = resolve(file);

  if (within(place.dir, key)) {
    return yield* new PackageError({ message: "the age private identity must be outside the office repository, which is mounted into OpenCode" });
  }

  if (within(place.state, key)) {
    return yield* new PackageError({ message: "the age private identity must be outside office runtime state; parts of that state are mounted into OpenCode" });
  }

  return key;
});

const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));

/** The JSON document `text` read with `schema`; a failure names `label` and withholds the contents. */
export function parsed<S extends Schema.ConstraintDecoder<unknown>>(schema: S, text: Redacted.Redacted<string>, label: string, options?: SchemaAST.ParseOptions): Effect.Effect<S["Type"], PackageError> {
  return Effect.gen(function* () {
    const document = decodeJson(Redacted.value(text));

    if (Result.isFailure(document)) {
      return yield* new PackageError({ message: `${label}: expected valid JSON (contents withheld)` });
    }
    const result = Schema.decodeUnknownResult(schema, options)(document.success);

    if (Result.isFailure(result)) {
      return yield* new PackageError({ message: `${label}: invalid fields (contents withheld)` });
    }

    return result.success;
  });
}

/** Portable sources belong to the office, never an absolute machine-specific path. */
export const source = Effect.fn("secrets.source")(function* (dir: string, file: string) {
  const path = resolve(dir, file);

  if (isAbsolute(file) || relative(dir, path).startsWith("..")) {
    return yield* new PackageError({ message: "secret/config sources must be relative paths inside the office" });
  }

  return path;
});

/** What a host tool did: its status and standard output; a tool that couldn't start reads as status 1. */
type ToolRun = { status: number; stdout: string };

export const runTool = Effect.fnUntraced(function* (command: string, args: ReadonlyArray<string>, { cwd, input, env }: { cwd?: string; input?: Redacted.Redacted<string>; env?: Record<string, string> } = {}) {
  return yield* Effect.scoped(Effect.gen(function* () {
    const stdin = input === undefined ? "ignore" : Stream.make(new TextEncoder().encode(Redacted.value(input)));
    const options = { cwd, stdin, stderr: "ignore", detached: false } satisfies ChildProcess.CommandOptions;
    const child = yield* (env === undefined ? ChildProcess.make(command, args, options) : ChildProcess.make(command, args, { ...options, env, extendEnv: true }));
    const [stdout, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: "unbounded" });

    return { status: Number(status), stdout } satisfies ToolRun;
  })).pipe(Effect.catchTag("PlatformError", () => Effect.succeed({ status: 1, stdout: "" } satisfies ToolRun)));
});

/** The decrypted JSON of the office-relative SOPS file `file`. */
export const decrypt = Effect.fn("secrets.decrypt")(function* (dir: string, file: string, { sops, identity }: Tools) {
  const path = yield* source(dir, file);
  const decrypted = yield* runTool(sops, ["decrypt", "--output-type", "json", path], { cwd: dir, env: { SOPS_AGE_KEY_FILE: identity } });

  if (decrypted.status !== 0) {
    return yield* new PackageError({ message: `cannot decrypt ${file}. Supply an authorized age identity (SOPS_AGE_KEY_FILE or the standard SOPS age keys.txt). For a new host, send its PUBLIC recipient to an authorized host, add it to .sops.yaml, then run sops updatekeys ${file} there and sync the encrypted file. A new key alone cannot decrypt existing secrets` });
  }

  return Redacted.make(decrypted.stdout);
});

/** Whether the office-relative SOPS `file` is YAML, by its name; any other is JSON. */
const isYaml = (file: string) => /\.ya?ml$/.test(file);

/** SOPS reads the plaintext, JSON, on its stdin, and writes the file's format, by its name: with no file named, not /dev/stdin, which can't open the socket Bun gives a child (ENXIO). */
export const encrypt = Effect.fn("secrets.encrypt")(function* (dir: string, file: string, plaintext: Redacted.Redacted<string>, sops: string) {
  const refused = new PackageError({ message: `cannot encrypt ${file}; configure public age recipients in .sops.yaml first (contents withheld)` });
  const target = yield* source(dir, file).pipe(Effect.mapError(() => refused));
  const encrypted = yield* runTool(sops, ["encrypt", "--filename-override", target, "--input-type", "json", "--output-type", isYaml(file) ? "yaml" : "json"], { cwd: dir, input: plaintext });

  if (encrypted.status !== 0) {
    return yield* refused;
  }

  return encrypted.stdout;
});

/** Replaces `path` whole by rename, from a temporary beside it. A failure is the platform's message. */
export const atomicWrite = Effect.fn("secrets.atomicWrite")(function* (path: string, content: string, mode: number = 0o600) {
  const fs = yield* FileSystem.FileSystem;
  const temporary = join(dirname(path), `${basename(path)}.${randomBytes(8).toString("hex")}.new`);

  yield* fs.makeDirectory(dirname(path), { recursive: true });
  yield* fs.writeFile(temporary, new TextEncoder().encode(content), { mode, flag: "wx" }).pipe(
    Effect.andThen(fs.rename(temporary, path)),
    Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
  );
}, Effect.catchTag("PlatformError", error => Effect.fail(new PackageError({ message: error.message }))));

/**
 * Runs `sops` with `args` on a copy of the SOPS file `path` and, when it succeeds, puts the copy in
 * its place by rename, so a reader watching `path` never sees it half-written, as `sops set` and
 * `unset` leave it while they rewrite it in place. The copy ends in the file's own name, so SOPS
 * reads the same format. Whether SOPS succeeded; on failure `path` is left as it was.
 */
const sopsOnCopy = Effect.fnUntraced(function* (sops: string, path: string, args: (copy: string) => ReadonlyArray<string>, options: { cwd: string; input?: Redacted.Redacted<string>; env: Record<string, string> }) {
  const fs = yield* FileSystem.FileSystem;
  const copy = join(dirname(path), `.${randomBytes(8).toString("hex")}.${basename(path)}`);

  return yield* fs.copyFile(path, copy).pipe(
    Effect.andThen(runTool(sops, args(copy), options)),
    Effect.flatMap(result => result.status === 0 ? Effect.as(fs.rename(copy, path), true) : Effect.succeed(false)),
    Effect.ensuring(fs.remove(copy, { force: true }).pipe(Effect.ignore)),
    Effect.catchTag("PlatformError", error => Effect.fail(new PackageError({ message: error.message }))),
  );
});

/** Whether `path` exists, as existsSync answers: an error reading it reads as no. */
export const exists = (path: string) => Effect.gen(function* () {
  return yield* (yield* FileSystem.FileSystem).exists(path);
}).pipe(Effect.orElseSucceed(() => false));

/** What `initializeIdentity` did: the identity's public recipient, and whether it wrote `.sops.yaml`. */
export type Identity = { recipient: string; sopsConfig: "created" | "preserved" };

/**
 * Creates the age identity `key` with `keygen` when it is missing, never replacing one, and a
 * `.sops.yaml` naming its public recipient when the office has none; never amends existing recipients.
 */
export const initializeIdentity = Effect.fn("secrets.initializeIdentity")(function* (dir: string, key: string, keygen: string) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* exists(key))) {
    yield* fs.makeDirectory(dirname(key), { recursive: true, mode: 0o700 }).pipe(Effect.mapError(error => new PackageError({ message: error.message })));
    const generated = yield* runTool(keygen, ["-o", key]);

    if (generated.status !== 0 || !(yield* fs.chmod(key, 0o600).pipe(Effect.as(true), Effect.orElseSucceed(() => false)))) {
      return yield* new PackageError({ message: "age identity generation failed; existing files were not replaced" });
    }
  }

  const derived = yield* runTool(keygen, ["-y", key]);

  if (derived.status !== 0) {
    return yield* new PackageError({ message: "cannot derive a public recipient from the selected age identity (contents withheld)" });
  }
  const recipient = derived.stdout.trim();
  const config = join(dir, ".sops.yaml");

  if (yield* exists(config)) {
    return { recipient, sopsConfig: "preserved" } satisfies Identity;
  }

  yield* atomicWrite(config, `creation_rules:\n  - path_regex: secrets/.*\\.enc\\.(json|yaml)$\n    age: ${recipient}\n`, 0o644);

  return { recipient, sopsConfig: "created" } satisfies Identity;
});

/**
 * The folder of the values the office's owner provides: every file in it is one owner's store, so
 * none is taken for a SOPS file the owner keeps in `secrets/` themselves, such as office.ts's.
 */
export const providedFolder = "secrets/provided";

/** Where the values the owner provides for `owner` (a package, or `office`) are kept: one flat SOPS file in the office. */
export function ownerFile(owner: string): string {
  return `${providedFolder}/${owner}.enc.json`;
}

/** What `providedFolder` holds: the owners whose store is there, and any other entry, by name. */
export const storedOwners = Effect.fn("secrets.storedOwners")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const folder = join(dir, providedFolder);

  if (!(yield* exists(folder))) {
    return { owners: [] as Array<string>, strays: [] as Array<string> };
  }
  const names = (yield* fs.readDirectory(folder).pipe(Effect.mapError(error => new PackageError({ message: error.message })))).sort();
  const store = /^([a-z0-9][a-z0-9-]*)\.enc\.json$/;

  return { owners: names.flatMap(name => store.exec(name)?.[1] ?? []), strays: names.filter(name => !store.test(name)) };
});

const index = (name: string) => `["${name}"]`;

/** The top-level keys of a SOPS YAML document: each an unindented `key:` line, quoted or not, as SOPS writes a flat map. */
function yamlKeys(text: string): Array<string> | undefined {
  // SOPS quotes a key YAML would read as another type, such as YES or OFF.
  const keys = [...text.matchAll(/^(?:"([^"]+)"|'([^']+)'|([^\s#:"'-][^:]*)):/gm)].map(match => match[1] ?? match[2] ?? match[3]);

  return keys.includes("sops") ? keys : undefined;
}

const Flat = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

function jsonKeys(text: string): Array<string> | undefined {
  const document = Schema.decodeUnknownResult(Flat)(text);

  return Result.isSuccess(document) && Object.hasOwn(document.success, "sops") ? Object.keys(document.success) : undefined;
}

/**
 * The names the office-relative SOPS `file` holds, from its plain keys, without decrypting; none
 * when there is no file. A file that isn't a flat SOPS document fails, naming it.
 */
export const storedNames = Effect.fn("secrets.storedNames")(function* (dir: string, file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* source(dir, file);

  if (!(yield* exists(path))) {
    return Option.none<ReadonlyArray<string>>();
  }
  const text = yield* fs.readFileString(path).pipe(Effect.mapError(error => new PackageError({ message: error.message })));
  const keys = isYaml(file) ? yamlKeys(text) : jsonKeys(text);

  if (keys === undefined) {
    return yield* new PackageError({ message: `${file} isn't a SOPS ${isYaml(file) ? "YAML" : "JSON"} file` });
  }

  return Option.some(keys.filter(key => key !== "sops"));
});

/**
 * Stores `value` as `name` in the office-relative SOPS `file`: `sops set` on a copy that replaces it
 * by rename, which leaves the other values' ciphertext as it was, or, with no file yet, a new one
 * encrypted to the recipients `.sops.yaml`'s creation rule names. The value reaches SOPS only on its standard input.
 */
export const storeValue = Effect.fn("secrets.storeValue")(function* (dir: string, file: string, name: string, value: Redacted.Redacted<string>, tools: Tools) {
  const path = yield* source(dir, file);

  if (Option.isNone(yield* storedNames(dir, file))) {
    const encrypted = yield* encrypt(dir, file, Redacted.make(JSON.stringify({ [name]: Redacted.value(value) })), tools.sops).pipe(
      Effect.mapError(() => new PackageError({ message: `no creation rule in .sops.yaml covers ${file}: add one whose path_regex matches it, naming this machine's age recipient (age-keygen -y <identity> prints it), as office setup writes; nothing was written` })),
    );

    return yield* atomicWrite(path, encrypted);
  }

  const stored = yield* sopsOnCopy(tools.sops, path, copy => ["set", "--value-stdin", copy, index(name)], { cwd: dir, input: Redacted.make(JSON.stringify(Redacted.value(value))), env: { SOPS_AGE_KEY_FILE: tools.identity } });

  if (!stored) {
    return yield* new PackageError({ message: `cannot store ${name} in ${file}: this machine's age identity can't decrypt it; it was left as it was` });
  }
});

/**
 * Removes `name` from the office-relative SOPS `file` with `sops unset`, leaving the other values'
 * ciphertext as it was. With `deleteEmpty`, a file left holding nothing is deleted; otherwise it
 * stays, an empty map.
 */
export const removeValue = Effect.fn("secrets.removeValue")(function* (dir: string, file: string, name: string, tools: Tools, { deleteEmpty }: { readonly deleteEmpty: boolean }) {
  const names = yield* storedNames(dir, file);

  if (Option.isNone(names) || !names.value.includes(name)) {
    return yield* new PackageError({ message: `${name} isn't stored in ${file}` });
  }
  const removed = yield* sopsOnCopy(tools.sops, yield* source(dir, file), copy => ["unset", copy, index(name)], { cwd: dir, env: { SOPS_AGE_KEY_FILE: tools.identity } });

  if (!removed) {
    return yield* new PackageError({ message: `cannot remove ${name} from ${file}: this machine's age identity can't decrypt it; it was left as it was` });
  }
  const left = yield* storedNames(dir, file);
  const empty = Option.isSome(left) && left.value.length === 0;

  if (deleteEmpty && empty) {
    yield* (yield* FileSystem.FileSystem).remove(yield* source(dir, file)).pipe(Effect.mapError(error => new PackageError({ message: error.message })));
  }

  return deleteEmpty && empty ? "deleted" : "kept";
});

/** The value `name` of the office-relative SOPS `file`, exactly as stored; it must be there. */
export const storedValue = Effect.fn("secrets.storedValue")(function* (dir: string, file: string, name: string, tools: Tools) {
  const read = yield* runTool(tools.sops, ["decrypt", "--extract", index(name), yield* source(dir, file)], { cwd: dir, env: { SOPS_AGE_KEY_FILE: tools.identity } });

  if (read.status !== 0) {
    return yield* new PackageError({ message: `cannot decrypt ${file}: this machine's age identity isn't one of its recipients (SOPS_AGE_KEY_FILE or the standard SOPS age keys.txt)` });
  }

  return Redacted.make(read.stdout);
});

/** Whether this machine's age identity decrypts the office-relative SOPS `file`. */
export const decrypts = Effect.fn("secrets.decrypts")(function* (dir: string, file: string, tools: Tools) {
  const read = yield* runTool(tools.sops, ["decrypt", "--output-type", "json", yield* source(dir, file)], { cwd: dir, env: { SOPS_AGE_KEY_FILE: tools.identity } });

  return read.status === 0;
});
