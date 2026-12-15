import { existsSync, readFileSync, watch } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Cause, Deferred, Effect, Option, Queue, Redacted, Ref, Schema, Stream } from "effect";
import type { Mcp } from "@opencode/plugin/effect";
import type { MCPDomain } from "@opencode/plugin/effect/mcp";
import { connectionFile, keyFrom, Pointer } from "../connection.ts";

class ExecutorFileError extends Schema.TaggedError<ExecutorFileError>()("ExecutorFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

type Connection = { readonly url: string; readonly key: Redacted.Redacted<string> };

/** What the plugin last read: the connection, or why there is none; `waiting` when that is an office not up yet. */
type Read = { readonly connection: Option.Option<Connection>; readonly problem?: string; readonly waiting?: boolean };

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

const read = Effect.fn("executor.read")(function* (path: string) {
  return yield* Effect.try({
    try: () => existsSync(path) ? readFileSync(path, "utf8") : undefined,
    catch: error => new ExecutorFileError({ path, message: errorMessage(error) }),
  });
});

const readPointer = Effect.fn("executor.pointer")(function* (path: string) {
  const text = yield* read(path);
  if (text === undefined) {
    return undefined;
  }
  return yield* Schema.decodeUnknownEffect(Pointer)(text).pipe(
    Effect.mapError(() => new ExecutorFileError({ path, message: `invalid ${path}` })),
  );
});

const same = (a: Option.Option<Connection>, b: Option.Option<Connection>) =>
  Option.isNone(a) || Option.isNone(b) ? Option.isNone(a) && Option.isNone(b) : a.value.url === b.value.url && Redacted.value(a.value.key) === Redacted.value(b.value.key);

/** One element when the watch of `folder` starts, then one for each event `wanted` keeps; the watcher closes with the stream's scope. */
function folderEvents(folder: string, wanted: (name: string | null) => boolean): Stream.Stream<void, ExecutorFileError> {
  return Stream.callback<void, ExecutorFileError>(queue => Effect.acquireRelease(
    Effect.try({
      try: () => {
        const watcher = watch(folder, (_event, name) => {
          if (wanted(name)) {
            Queue.offerUnsafe(queue, undefined);
          }
        });

        watcher.on("error", error => Queue.failCauseUnsafe(queue, Cause.fail(new ExecutorFileError({ path: folder, message: `the watch of ${folder} failed: ${error.message}` }))));
        Queue.offerUnsafe(queue, undefined);

        return watcher;
      },
      catch: error => new ExecutorFileError({ path: folder, message: `can't watch ${folder}: ${errorMessage(error)}` }),
    }),
    watcher => Effect.sync(() => watcher.close()),
  ));
}

// Watch the parent so an atomic rename also counts. Follow missing parents as they appear.
function changes(path: string): Stream.Stream<void, ExecutorFileError> {
  const folder = dirname(path);
  return Stream.unwrap(Effect.sync(() => existsSync(folder)
    ? folderEvents(folder, name => name === null || name === basename(path))
    : Stream.concat(Stream.make(undefined), changes(folder).pipe(
      Stream.filter(() => existsSync(folder)),
      Stream.take(1),
      Stream.flatMap(() => changes(path)),
    ))));
}

const unavailable = (problem: string, waiting = false): Read => ({ connection: Option.none(), problem, waiting });

const followKey = Effect.fnUntraced(function* (path: string) {
  const pointer = yield* readPointer(path);
  if (!pointer) {
    return Stream.make(unavailable(`office up writes ${connectionFile}`, true));
  }
  return changes(pointer.envFile).pipe(Stream.mapEffect(() => read(pointer.envFile).pipe(
    Effect.map((text): Read => {
      const key = text && keyFrom(text);
      return key ? { connection: Option.some({ url: pointer.url, key }) } : unavailable("no key yet; run office executor setup", true);
    }),
    Effect.catch(error => Effect.succeed(unavailable(error.message))),
  )));
}, Effect.catch(error => Effect.succeed(Stream.make(unavailable(error.message)))));

/**
 * Serves the office-executor server to OpenCode's MCP loads from what it last read; the first
 * read finishes before the transform registers. No address, or no key: no server, one log line
 * for each new reason, at info for an office not up yet and at error otherwise.
 */
export const serveExecutor = Effect.fn("executor.serve")(function* (mcp: Pick<MCPDomain, "transform" | "reload">, office: string) {
  const current = yield* Ref.make<Read>({ connection: Option.none() });
  const served = yield* Ref.make(false);
  const first = yield* Deferred.make<void>();
  const refresh = (next: Read) => Effect.gen(function* () {
    const last = yield* Ref.getAndSet(current, next);

    if (next.problem !== undefined && next.problem !== last.problem) {
      const message = `executor plugin: no office-executor MCP server: ${next.problem}`;

      yield* next.waiting ? Effect.logInfo(message) : Effect.logError(message);
    }

    if (!same(last.connection, next.connection) && (yield* Ref.get(served))) {
      yield* mcp.reload();
    }
  });

  const path = join(office, connectionFile);
  yield* changes(path).pipe(
    Stream.switchMap(() => Stream.unwrap(followKey(path))),
    Stream.runForEach(next => refresh(next).pipe(Effect.andThen(Deferred.succeed(first, undefined)))),
    Effect.catch(error => Effect.logError(`executor plugin: ${error.message}`).pipe(Effect.andThen(Deferred.succeed(first, undefined)))),
    Effect.forkScoped({ startImmediately: true }),
  );

  yield* Deferred.await(first);

  yield* mcp.transform((editor) => {
    const { connection } = Ref.getUnsafe(current);

    // Browser elicitation turns approvals into links for the user.
    if (Option.isSome(connection)) {
      editor.set("office-executor", {
        type: "remote",
        url: `${connection.value.url}/mcp?elicitation_mode=browser`,
        oauth: false,
        headers: { Authorization: `Bearer ${Redacted.value(connection.value.key)}` },
      } satisfies Mcp.ServerConfig);
    }
  });

  yield* Ref.set(served, true);
});
