// The `office-executor` MCP server: the office's Executor at the address `office up` writes to the
// gitignored `.opencode/office-executor.url`, with the office's key as a bearer token. The key never
// sits in the office folder: the plugin asks `office executor token` for it when it loads and each
// time the address file changes (every `up` writes it, and so does saving a new key), holds it in
// memory, and has OpenCode load its MCP servers again when the address or key differs.
import { existsSync, readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { Cause, Deferred, Effect, Option, Queue, Redacted, Ref, Schema, Stream } from "effect";
import type { Mcp } from "@opencode/plugin/effect";
import type { MCPDomain } from "@opencode/plugin/effect/mcp";
import { runOffice } from "./office-command.ts";

class ExecutorFileError extends Schema.TaggedError<ExecutorFileError>()("ExecutorFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

type Connection = { readonly url: string; readonly key: Redacted.Redacted<string> };

/** What the plugin last read: the connection, or why there is none; `waiting` when that is an office not up yet. */
type Read = { readonly connection: Option.Option<Connection>; readonly problem?: string; readonly waiting?: boolean };

const addressName = "office-executor.url";

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

const readAddress = Effect.fn("office.executorAddress")(function* (office: string) {
  const path = join(office, ".opencode", addressName);

  return yield* Effect.try({ try: () => existsSync(path) ? readFileSync(path, "utf8").trim() || undefined : undefined, catch: error => new ExecutorFileError({ path, message: errorMessage(error) }) });
});

/** The office's key from `office executor token`, or why it couldn't be had; never the command's output on standard output. */
const readKey = Effect.fn("office.executorKey")(function* (office: string) {
  const finished = yield* runOffice(office, ["executor", "token"]);

  if (finished === undefined) {
    return { problem: "no office on PATH to ask for the Executor key" };
  }

  if (finished.status !== 0 || finished.stdout === "") {
    return { problem: `office executor token failed: ${finished.stderr.trim().split("\n")[0] || `exit status ${finished.status}`}` };
  }

  return { key: Redacted.make(finished.stdout) };
});

const readConnection = Effect.fnUntraced(function* (office: string) {
  const url = yield* readAddress(office);

  if (url === undefined) {
    return { connection: Option.none(), problem: "no Executor address yet; office up writes .opencode/office-executor.url", waiting: true } satisfies Read;
  }
  const read = yield* readKey(office);

  return read.key === undefined
    ? { connection: Option.none(), problem: read.problem } satisfies Read
    : { connection: Option.some({ url, key: read.key }) } satisfies Read;
}, Effect.catch(error => Effect.succeed({ connection: Option.none(), problem: `cannot read the Executor connection: ${error.message}` } satisfies Read)));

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

/**
 * One element when the watch starts, then one each time the address file may have changed: written
 * in place, replaced by rename or removed. It watches `.opencode/`, and while that doesn't exist,
 * the office folder until it appears, whose own first element checks again.
 */
function watchAddress(office: string): Stream.Stream<void, ExecutorFileError> {
  const folder = join(office, ".opencode");

  return Stream.unwrap(Effect.sync(() => existsSync(folder)
    ? folderEvents(folder, name => name === null || name === addressName)
    : Stream.concat(Stream.make(undefined), folderEvents(office, name => name === null || name === ".opencode").pipe(
      Stream.filter(() => existsSync(folder)),
      Stream.take(1),
      Stream.flatMap(() => folderEvents(folder, name => name === null || name === addressName)),
    ))));
}

/**
 * Serves the office-executor server to OpenCode's MCP loads from what it last read; the first
 * read finishes before the transform registers. No address, or no key: no server, one log line
 * for each new reason, at info for an office not up yet and at error otherwise.
 */
export const serveExecutor = Effect.fn("office.serveExecutor")(function* (mcp: Pick<MCPDomain, "transform" | "reload">, office: string) {
  const current = yield* Ref.make<Read>({ connection: Option.none() });
  const served = yield* Ref.make(false);
  const first = yield* Deferred.make<void>();
  // Changes that arrive during a read are one read after it.
  const changes = yield* Queue.sliding<void>(1);

  const refresh = Effect.gen(function* () {
    const next: Read = yield* readConnection(office);
    const last = yield* Ref.getAndSet(current, next);

    if (next.problem !== undefined && next.problem !== last.problem) {
      const message = `office plugin: no office-executor MCP server: ${next.problem}`;

      yield* next.waiting ? Effect.logInfo(message) : Effect.logError(message);
    }

    if (!same(last.connection, next.connection) && (yield* Ref.get(served))) {
      yield* mcp.reload();
    }
  });

  yield* Stream.fromQueue(changes).pipe(
    Stream.runForEach(() => refresh.pipe(Effect.andThen(Deferred.succeed(first, undefined)))),
    Effect.forkScoped({ startImmediately: true }),
  );

  yield* watchAddress(office).pipe(
    Stream.runForEach(() => Queue.offer(changes, undefined)),
    Effect.catch(error => Effect.logError(`office plugin: stopped following the Executor address: ${error.message}`).pipe(Effect.andThen(Queue.offer(changes, undefined)))),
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
