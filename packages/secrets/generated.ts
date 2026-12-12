// The values office up generates for packages, on this machine only: one env file per package in
// the secrets package's machine folder, mode 600, which Compose interpolates.
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { Effect, FileSystem } from "effect";
import { PackageError } from "@office/core/sdk";

/** How one value is generated, as a definition's `secrets` field declares it. */
export type Secret = { readonly generate: "hex" | "base64"; readonly bytes: number; readonly prefix?: string };

/** The file of package `owner`'s generated values, in the secrets package's machine folder `machineData`. */
export function generatedFile(machineData: string, owner: string): string {
  return join(machineData, "generated", `${owner}.env`);
}

// The env file is rewritten as it was read, a leading BOM included.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** The KEY=value lines of `path`; a missing file is empty. */
export const readGenerated = Effect.fn("secrets.readGenerated")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false)))) {
    return {};
  }

  return Object.fromEntries(
    (yield* fs.readFileString(path))
      .split("\n")
      .filter((line) => line.includes("=") && !line.startsWith("#"))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new PackageError({ message: error.message }))));

const generate = (secret: Secret) => Effect.sync(() => {
  const bytes = randomBytes(secret.bytes);

  return `${secret.prefix ?? ""}${bytes.toString(secret.generate)}`;
});

/**
 * Adds each of `secrets` missing from the env file at `path` (mode 600, in a folder of mode 700) and
 * succeeds with the names it added. An existing value is never replaced: services sign users in and
 * encrypt with them.
 */
export const ensureGenerated = Effect.fn("secrets.ensureGenerated")(function* (path: string, secrets: { readonly [name: string]: Secret }) {
  const fs = yield* FileSystem.FileSystem;
  const existing = yield* readGenerated(path);
  const missing = Object.keys(secrets).filter((key) => existing[key] === undefined);
  const before = (yield* fs.exists(path)) ? utf8.decode(yield* fs.readFile(path)) : "";
  const lines = yield* Effect.forEach(missing, (key) => generate(secrets[key]).pipe(Effect.map((value) => `${key}=${value}\n`)));

  yield* fs.makeDirectory(dirname(path), { recursive: true, mode: 0o700 });
  yield* fs.chmod(dirname(path), 0o700);
  yield* fs.writeFileString(path, `${before}${before === "" || before.endsWith("\n") ? "" : "\n"}${lines.join("")}`, { mode: 0o600 });
  yield* fs.chmod(path, 0o600);

  return missing;
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new PackageError({ message: error.message }))));

/**
 * The generated value `key` of package `owner`, when `declared` (the owner's declarations) holds it.
 * It is never generated here.
 */
export const generatedValue = Effect.fn("secrets.generatedValue")(function* (machineData: string, owner: string, key: string, declared: boolean) {
  if (!declared) {
    return yield* new PackageError({ message: `no installed package ${owner} declares ${key}` });
  }
  const values = yield* readGenerated(generatedFile(machineData, owner));

  if (!Object.hasOwn(values, key)) {
    return yield* new PackageError({ message: `${owner}: ${key} has not been generated; run office up` });
  }

  return values[key];
});
