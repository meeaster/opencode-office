// Transports and the response fields the context engine decodes. The CLI reaches OpenCode through
// its own `opencode api`, which discovers the server and signs in, so office never reads the server's
// password; Desktop passes its verified read-only connection. Failures name the request and status,
// never the answer's body.
import { Effect, Option, Schema, Stream } from "effect";
import type { PlatformError } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { PackageError } from "@office/core/sdk";
import { StoredMessage } from "./first-turn.ts";

export type Method = "GET" | "POST" | "DELETE";

/** An answer and its status; `opencode api` reports 200 for every success. */
export type Answer = { readonly status: number; readonly body: Schema.Json | undefined };

/** A read-only request to the selected OpenCode server: all an existing-session read needs. */
export type Get = (path: string) => Effect.Effect<Answer, PackageError, ChildProcessSpawner.ChildProcessSpawner>;

/** Any request, for the CLI's fresh probe. */
export type Api = (method: Method, path: string, body?: unknown) => Effect.Effect<Answer, PackageError, ChildProcessSpawner.ChildProcessSpawner>;

const text = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) => Stream.mkString(Stream.decodeText(stream));

const run = (executable: string, args: ReadonlyArray<string>) => Effect.scoped(Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(executable, args, { stdin: "ignore", stdout: "pipe", stderr: "pipe" }));
  const [stdout, stderr, status] = yield* Effect.all([text(child.stdout), text(child.stderr), child.exitCode], { concurrency: "unbounded" });

  return { stdout, stderr, status: Number(status) };
})).pipe(
  Effect.catchTag("PlatformError", error => Effect.fail(new PackageError({ message: `could not run ${executable}: ${error.message}` }))),
  Effect.timeoutOrElse({ duration: "2 minutes", orElse: () => Effect.fail(new PackageError({ message: `${executable} ${args.slice(0, 2).join(" ")} did not finish within 2 minutes` })) }),
);

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/** An answer's body as JSON: null when empty, undefined when it isn't JSON. */
export const parse = (body: string): Schema.Json | undefined => (body.trim() === "" ? null : Option.getOrUndefined(decodeJson(body)));

/**
 * Requests through `opencode api`, after `opencode service status` shows a running server:
 * `opencode api` would otherwise start one.
 */
export const openCodeApi = Effect.fn("opencode.context.api")(function* (executable: string) {
  const status = yield* run(executable, ["service", "status"]);
  const server = status.stdout.trim();

  if (status.status !== 0 || server === "" || server === "stopped") {
    return yield* new PackageError({ message: "no OpenCode server is running for this user; start the office's server with office up" });
  }
  const api: Api = (method, path, body) => Effect.gen(function* () {
    const answer = yield* run(executable, ["api", method, path, ...(body === undefined ? [] : ["--data", JSON.stringify(body)])]);
    const http = /^HTTP (\d{3})\b/m.exec(answer.stderr);

    if (answer.status === 0) {
      return { status: 200, body: parse(answer.stdout) };
    }

    if (http === null) {
      return yield* new PackageError({ message: `opencode api ${method} ${path.split("?")[0]} failed: ${answer.stderr.trim().split("\n")[0].slice(0, 160) || `exit ${answer.status}`}` });
    }

    return { status: Number(http[1]), body: parse(answer.stdout) };
  });

  return { api, server };
});

const tagOf = (answer: Answer) => {
  const tag = typeof answer.body === "object" && answer.body !== null && "_tag" in answer.body ? answer.body._tag : undefined;

  return typeof tag === "string" && /^[A-Za-z]+$/.test(tag) ? tag : undefined;
};

/** A successful answer decoded with `schema`; other answers fail naming the request and status. */
const decode = <S extends Schema.Decoder<unknown>>(answer: Answer, schema: S, shown: string) => Effect.gen(function* () {
  const tag = tagOf(answer);

  if (answer.status === 404 && tag === undefined && shown.includes(" /api/experimental/")) {
    return yield* new PackageError({ message: `this OpenCode server doesn't offer ${shown}, an experimental endpoint; check the OpenCode version` });
  }

  if (answer.status < 200 || answer.status > 299) {
    return yield* new PackageError({ message: `OpenCode answered HTTP ${answer.status} to ${shown}${tag === undefined ? "" : ` (${tag})`}` });
  }

  return yield* Schema.decodeUnknownEffect(schema)(answer.body).pipe(Effect.mapError(() => new PackageError({ message: `OpenCode's answer to ${shown} isn't in the shape this office reads; check the OpenCode version` })));
});

export const read = <S extends Schema.Decoder<unknown>>(get: Get, schema: S, path: string) => Effect.flatMap(get(path), answer => decode(answer, schema, `GET ${path.split("?")[0]}`));

export const send = <S extends Schema.Decoder<unknown>>(api: Api, schema: S, method: Method, path: string, body?: unknown) => Effect.flatMap(api(method, path, body), answer => decode(answer, schema, `${method} ${path.split("?")[0]}`));

export const locationQuery = (directory: string) => `location%5Bdirectory%5D=${encodeURIComponent(directory)}`;

const Int = Schema.Number;

const Tokens = Schema.Struct({ input: Int, cacheRead: Int, cacheWrite: Int });

const Part = Schema.Struct({ source: Schema.String, label: Schema.String, chars: Int, tokens: Int, text: Schema.optionalKey(Schema.String) });

/** The fields of OpenCode's experimental context usage the engine reads. */
export const Usage = Schema.Struct({
  data: Schema.Struct({
    compactionCount: Int,
    estimatedTotal: Int,
    window: Schema.Struct({ measured: Int, limit: Int, compactionTrigger: Schema.optionalKey(Int) }),
    cache: Schema.Struct({ session: Tokens }),
    prompt: Schema.Struct({ source: Schema.String, system: Schema.Array(Part), tools: Schema.Array(Part) }),
    buckets: Schema.Array(Schema.Struct({ id: Schema.String, tokens: Int, items: Schema.Array(Schema.Struct({ tokens: Int, ref: Schema.optionalKey(Schema.Struct({ kind: Schema.String })) })) })),
    steps: Schema.Array(Schema.Struct({ prompt: Int, delta: Int, primary: Schema.optionalKey(Schema.String) })),
  }),
});

/** The raw context index: message references and sizes, never bodies. */
export const Raw = Schema.Struct({ data: Schema.Struct({ parts: Schema.Array(Schema.Struct({ slot: Schema.String, category: Schema.String, tokens: Int, ref: Schema.optionalKey(Schema.Struct({ messageID: Schema.optionalKey(Schema.String) })) })) }) });

const ModelRef = Schema.Struct({ providerID: Schema.String, id: Schema.String, variant: Schema.optionalKey(Schema.String) });

export const Session = Schema.Struct({
  data: Schema.Struct({
    id: Schema.String,
    parentID: Schema.optionalKey(Schema.NullOr(Schema.String)),
    model: Schema.optionalKey(Schema.NullOr(ModelRef)),
    location: Schema.Struct({ directory: Schema.String }),
    time: Schema.optionalKey(Schema.Struct({ created: Schema.optionalKey(Int), updated: Schema.optionalKey(Int) })),
    tokens: Schema.Struct({ input: Int, output: Int, cache: Schema.Struct({ read: Int, write: Int }) }),
  }),
});

export const SessionList = Schema.Struct({ data: Schema.Array(Session.fields.data) });

export const Active = Schema.Struct({ data: Schema.Record(Schema.String, Schema.Unknown) });

export const Created = Schema.Struct({ data: Schema.Struct({ id: Schema.String }) });

export const Accepted = Schema.Unknown;

export const DefaultModel = Schema.Struct({ data: Schema.NullOr(Schema.Struct({ providerID: Schema.String, id: Schema.String })) });

export const Entries = Schema.Struct({ data: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String })) });

export const Skills = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.optionalKey(Schema.String), path: Schema.String, content: Schema.optionalKey(Schema.String) })) });

export const Mcp = Schema.Struct({ data: Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.Struct({ status: Schema.String }) })) });

export const Plugins = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String, source: Schema.Struct({ type: Schema.String, path: Schema.optionalKey(Schema.String) }), state: Schema.Struct({ status: Schema.String }) })) });

export const Messages = Schema.Struct({ data: Schema.Array(Schema.Struct({ type: Schema.String })) });

export const StoredMessages = Schema.Struct({ data: Schema.Array(StoredMessage), cursor: Schema.optionalKey(Schema.Struct({ next: Schema.optionalKey(Schema.NullOr(Schema.String)) })) });

export const Info = Schema.Struct({ version: Schema.String });