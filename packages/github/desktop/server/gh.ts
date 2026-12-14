import { Effect, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { resolveTool } from "@office/core/tools/applied";
import type { Query } from "./queries.ts";

const inherited = [
  "HOME", "PATH", "USER", "LANG", "LC_ALL", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "GH_CONFIG_DIR",
  "DBUS_SESSION_BUS_ADDRESS", "SSL_CERT_DIR", "SSL_CERT_FILE", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY",
  "https_proxy", "http_proxy", "no_proxy",
];

const environment = () => ({
  ...Object.fromEntries(inherited.map(name => [name, process.env[name]])),
  GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1", GH_PAGER: "cat", NO_COLOR: "1",
});

const bounded = <E>(stream: Stream.Stream<Uint8Array, E>, limit: number) => Effect.gen(function* () {
  const chunks: Array<Uint8Array> = [];
  let size = 0;

  yield* Stream.runForEach(stream, chunk => {
    size += chunk.byteLength;
    if (size > limit) {
      return Effect.fail("unavailable" as const);
    }
    chunks.push(chunk);
    return Effect.void;
  });

  return Buffer.concat(chunks).toString("utf8");
});

export const gh = Effect.fn("github.read")(function* (dir: string, query: Query) {
  const tool = yield* resolveTool(dir, { name: "gh", minimum: "2.104.0", bin: "gh" }).pipe(Effect.mapError(() => "tool" as const));

  if (tool.status !== "ready") {
    return yield* Effect.fail("tool" as const);
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make(tool.path, ["api", "graphql", "--hostname", "github.com", "--include", "--input", "-"], {
    env: environment(), extendEnv: false, stdin: Stream.make(Buffer.from(JSON.stringify(query))), stdout: "pipe", stderr: "pipe",
  });
  const child = yield* spawner.spawn(command).pipe(Effect.mapError(() => "tool" as const));
  const [stdout, stderr, exit] = yield* Effect.all([bounded(child.stdout, 2 << 20), bounded(child.stderr, 16 << 10), child.exitCode], { concurrency: 3 })
    .pipe(Effect.mapError(() => "unavailable" as const));

  if (!stdout && exit !== 0) {
    return yield* Effect.fail(/gh auth login|authentication required|not logged/i.test(stderr) ? "auth" as const : "offline" as const);
  }
  return stdout;
}, Effect.scoped, effect => effect.pipe(
  Effect.timeout("12 seconds"),
  Effect.catchTag("TimeoutError", () => Effect.fail("timeout" as const)),
));

const Id = Schema.NonEmptyString.check(Schema.isMaxLength(256));
const Graph = Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({
    type: Schema.optionalKey(Schema.String),
    extensions: Schema.optionalKey(Schema.NullOr(Schema.Struct({
      saml_failure: Schema.optionalKey(Schema.Boolean),
    }))),
    path: Schema.optionalKey(Schema.Array(Schema.Union([Schema.String, Schema.Number]))),
    message: Schema.optionalKey(Schema.String),
  }))),
  data: Schema.optionalKey(Schema.NullOr(Schema.Struct({
    viewer: Schema.optionalKey(Schema.NullOr(Schema.Struct({
      id: Id, login: Schema.NonEmptyString.check(Schema.isPattern(/^[\w-]{1,100}$/)),
      pullRequests: Schema.optionalKey(Schema.Unknown), contributionsCollection: Schema.optionalKey(Schema.Unknown),
    }))),
    rateLimit: Schema.optionalKey(Schema.NullOr(Schema.Struct({
      remaining: Schema.Int, resetAt: Schema.String,
    }))),
    repository: Schema.optionalKey(Schema.Unknown), search: Schema.optionalKey(Schema.Unknown), recent: Schema.optionalKey(Schema.Unknown),
  }))),
});
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Graph));
export type Data = NonNullable<typeof Graph.Type["data"]>;
export type Viewer = NonNullable<Data["viewer"]>;
export type Failure = "tool" | "auth" | "offline" | "timeout" | "limited" | "unavailable" | "changed";

const timestamp = (ms: number) => Number.isFinite(ms) && ms > 0 && ms < 8.64e15 - 2000 ? ms : 0;

export function response(stdout: string, now: number) {
  const split = /\r?\n\r?\n/.exec(stdout);
  const headers = split ? stdout.slice(0, split.index) : "";
  const status = Number(/^HTTP\/[\d.]+ (\d{3})\b/.exec(headers)?.[1]);
  const header = (name: string) => new RegExp(`^${name}:[ \\t]*([^\\r\\n]+)`, "im").exec(headers)?.[1].trim();
  const retry = header("retry-after");
  const until = retry && /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry ?? "");
  const graph = split ? Option.getOrUndefined(decode(stdout.slice(split.index + split[0].length))) : undefined;
  const errors = graph?.errors ?? [];
  const data = graph?.data;
  const rate = data?.rateLimit;
  const exhausted = header("x-ratelimit-remaining") === "0" || rate?.remaining === 0;
  const reset = exhausted ? timestamp(Number(header("x-ratelimit-reset")) * 1000) : 0;
  const deadline = Math.max(timestamp(until), reset, rate?.remaining === 0 ? timestamp(Date.parse(rate.resetAt)) : 0);
  const limitError = errors.some(e => e.type === "RATE_LIMITED" || /rate limit/i.test(e.message ?? "")) || /rate limit/i.test(graph?.message ?? "");
  const limited = exhausted || !!retry || status === 429 || limitError;
  const blocked = (reason: Failure) => ({ reason, deadline, limited });

  if (status === 401 || errors.some(e => e.type === "UNAUTHENTICATED")) {
    return blocked("auth");
  }
  if (limited && (status !== 200 || !data?.viewer || limitError)) {
    return blocked("limited");
  }
  if (status >= 500) {
    return blocked("offline");
  }
  if (status !== 200 || !graph) {
    return blocked("unavailable");
  }
  if (!data?.viewer) {
    return blocked(data?.viewer === null ? "auth" : "unavailable");
  }

  const unavailable = new Set<string>();
  const missingChecks = new Set<number>();
  const ssoPulls = new Set<number>();
  for (const { path, type, extensions } of errors) {
    if (type === "FORBIDDEN" && extensions?.saml_failure && path?.length === 4
      && path[0] === "viewer" && path[1] === "pullRequests" && path[2] === "nodes" && typeof path[3] === "number") {
      ssoPulls.add(path[3]);
    } else if (path?.includes("statusCheckRollup")) {
      unavailable.add("checks");
      const index = path[path.indexOf("statusCheckRollup") - 1];
      if (typeof index === "number") {
        missingChecks.add(index);
      }
    } else if (path?.includes("reviewDecision") || path?.includes("latestReviews") || path?.includes("reviewRequests")) {
      unavailable.add("reviews");
    } else if (path?.includes("contributionsCollection")) {
      unavailable.add("contributions");
    } else {
      unavailable.add("pull requests");
    }
  }

  return { data, viewer: data.viewer, unavailable, missingChecks, ssoPulls, deadline, limited };
}
