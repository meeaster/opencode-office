// A secret the owner provided, as a plugin or script reads it: `readSecret(officeRoot, { package,
// name })`, through `@office/core/secrets/applied`. It runs the office's applied SOPS directly, with this
// process's age identity, and imports only `effect`, Node's built-ins and what a plugin bundles, so
// a plugin runs it with no platform services. It waits for SOPS, so it can't run inside a
// synchronous transform: a plugin reads in its effect, again each time `watchSecret` says the file
// changed, and serves the value it holds.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, watch } from "node:fs";
import { join, resolve } from "node:path";
import { Cause, Effect, Queue, Redacted, Result, Schema, Stream } from "effect";
import { resolveTool } from "@office/core/tools/applied";
import { floors } from "@office/core/office/floors";

/** Which secret: the package that declares it, or `office` for the office's own entries, and its name. */
export type SecretRef = { readonly package: string; readonly name: string };

/**
 * A provided secret: its value; `missing`, when the file's plain key names don't hold it; or
 * `locked`, when it is stored but can't be decrypted here, with why (never the value).
 */
export type SecretState =
  | { readonly state: "ready"; readonly value: Redacted.Redacted<string> }
  | { readonly state: "missing" }
  | { readonly state: "locked"; readonly reason: string };

/** The office-relative file that holds `owner`'s provided secrets. */
export function secretFile(owner: string): string {
  return `secrets/provided/${owner}.enc.json`;
}

const Stored = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

/** The value of `ref` in the office at `officeRoot`; it never fails. */
export const readSecret = Effect.fn("secrets.readSecret")(function* (officeRoot: string, ref: SecretRef) {
  const file = secretFile(ref.package);
  const path = join(resolve(officeRoot), file);
  const text = yield* Effect.sync(() => Result.try(() => existsSync(path) ? readFileSync(path, "utf8") : undefined));

  if (Result.isFailure(text)) {
    return { state: "locked", reason: `${file} can't be read` } satisfies SecretState;
  }

  if (text.success === undefined) {
    return { state: "missing" } satisfies SecretState;
  }
  const stored = Schema.decodeUnknownResult(Stored)(text.success);

  if (Result.isFailure(stored) || !Object.hasOwn(stored.success, "sops")) {
    return { state: "locked", reason: `${file} isn't a SOPS JSON file` } satisfies SecretState;
  }

  if (ref.name === "sops" || !Object.hasOwn(stored.success, ref.name)) {
    return { state: "missing" } satisfies SecretState;
  }
  const sops = yield* resolveTool(officeRoot, { name: "sops", minimum: floors.sops, bin: "sops" }).pipe(Effect.result);

  if (Result.isFailure(sops) || sops.success.status !== "ready") {
    return { state: "locked", reason: "the office's sops isn't ready here; office up applies it" } satisfies SecretState;
  }
  const value = yield* extract(sops.success.path, path, ref.name);

  return Result.match(value, {
    onSuccess: value => ({ state: "ready", value }) satisfies SecretState,
    onFailure: () => ({ state: "locked", reason: `${file} can't be decrypted here; this machine has no age identity for it` }) satisfies SecretState,
  });
});

/** `name` of the SOPS file `path`, exactly as stored, or a failure without SOPS's words. */
function extract(sops: string, path: string, name: string): Effect.Effect<Result.Result<Redacted.Redacted<string>, void>> {
  return Effect.callback<Result.Result<Redacted.Redacted<string>, void>>(resume => {
    const child = execFile(sops, ["decrypt", "--extract", `["${name}"]`, path], { encoding: "utf8", maxBuffer: 1 << 20 }, (error, stdout) => {
      resume(Effect.succeed(error === null ? Result.succeed(Redacted.make(stdout)) : Result.failVoid));
    });

    return Effect.sync(() => child.kill());
  });
}

/** A watch of the secrets' file that couldn't start or failed. */
export class SecretWatchError extends Schema.TaggedError<SecretWatchError>()("SecretWatchError", {
  path: Schema.String,
  message: Schema.String,
}) {}

/** One element when the watch of `folder` starts, then one for each event `wanted` keeps; the watcher closes with the stream's scope. */
function folderEvents(folder: string, wanted: (name: string | null) => boolean): Stream.Stream<void, SecretWatchError> {
  return Stream.callback<void, SecretWatchError>(queue => Effect.acquireRelease(
    Effect.try({
      try: () => {
        const watcher = watch(folder, (_event, name) => {
          if (wanted(name)) {
            Queue.offerUnsafe(queue, undefined);
          }
        });

        watcher.on("error", error => Queue.failCauseUnsafe(queue, Cause.fail(new SecretWatchError({ path: folder, message: `the watch of ${folder} failed: ${error.message}` }))));
        Queue.offerUnsafe(queue, undefined);

        return watcher;
      },
      catch: error => new SecretWatchError({ path: folder, message: `can't watch ${folder}: ${error instanceof Error ? error.message : String(error)}` }),
    }),
    watcher => Effect.sync(() => watcher.close()),
  ));
}

/**
 * Events for `name` in `folder`, reached from `parent` through `missing`, the folders under it that
 * don't exist yet: each is waited for in its parent, whose own first element checks again, so a
 * folder made while the watch moves down isn't missed.
 */
function following(parent: string, missing: ReadonlyArray<string>, name: string): Stream.Stream<void, SecretWatchError> {
  if (missing.length === 0) {
    return folderEvents(parent, changed => changed === null || changed === name);
  }
  const [next, ...rest] = missing;
  const child = join(parent, next);

  return Stream.unwrap(Effect.sync(() => existsSync(child)
    ? following(child, rest, name)
    : folderEvents(parent, changed => changed === null || changed === next).pipe(
      Stream.filter(() => existsSync(child)),
      Stream.take(1),
      Stream.flatMap(() => following(child, rest, name)),
    )));
}

/**
 * One element when the watch starts, then one each time `owner`'s file may have changed: written
 * in place by `sops set`, replaced by rename, as `office secrets set` writes a new file, or removed.
 * It watches `secrets/provided/`, and while that or `secrets/` doesn't exist, the folder above.
 */
export function watchSecret(officeRoot: string, owner: string): Stream.Stream<void, SecretWatchError> {
  const root = resolve(officeRoot);
  const name = `${owner}.enc.json`;

  // Without the folder the watch starts at once: there is nothing to read yet.
  return Stream.unwrap(Effect.sync(() => existsSync(join(root, "secrets/provided"))
    ? following(root, ["secrets", "provided"], name)
    : Stream.concat(Stream.make(undefined), following(root, ["secrets", "provided"], name))));
}
