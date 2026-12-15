import { Config, Effect, FileSystem, Option, Redacted, Result, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpMethod } from "effect/http";
import type { JsonValue, OfficeInfo } from "@office/core/sdk";
import { keyFrom } from "./connection.ts";

export class ExecutorRequestError extends Schema.TaggedError<ExecutorRequestError>()("ExecutorRequestError", {
  message: Schema.String,
  status: Schema.optionalKey(Schema.Number),
}) {}

type Connection = { url: string; token?: Redacted.Redacted<string>; override?: boolean };
export type ExecutorAccess = { request: Call; opencode?: { url: string; directory: string } };

export function access(connection: Connection, server?: OfficeInfo["opencode"], readOnly = false): ExecutorAccess {
  const request = client(connection, readOnly);
  return server ? { request, opencode: { url: server.containerUrl, directory: server.directory } } : { request };
}

export const localKey = Effect.fn("executor.localKey")(function* (path: string) {
  const explicit = yield* Config.option(Config.Redacted("EXECUTOR_TOKEN")).pipe(Effect.orDie);
  if (Option.isSome(explicit) && Redacted.value(explicit.value).trim()) {
    return { token: explicit.value, override: true };
  }
  const fs = yield* FileSystem.FileSystem;
  const text = (yield* fs.exists(path)) ? yield* fs.readFileString(path) : "";
  const token = keyFrom(text);
  return token ? { token, override: false, organization: /^EXECUTOR_ORGANIZATION=(.*)$/m.exec(text)?.[1].trim() } : undefined;
});

/** Calls Executor's HTTP API: the parsed JSON answer, or null for an empty one; the caller decodes it. */
export type Call = (method: string, path: string, body?: JsonValue, options?: { timeout?: number }) => Effect.Effect<JsonValue, ExecutorRequestError>;

const isJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Json));

/**
 * Requests against the connection's Executor only: `path` must start with one `/` and stay on its
 * origin, and a redirect is refused rather than followed, so the token never goes elsewhere. An
 * error names the method, path, status and response, with the token masked, and carries the status.
 */
export function client({ url, token: redacted, override }: Connection, readOnly = false): Call {
  const origin = new URL(url).origin;

  return (method: string, path: string, body?: JsonValue, { timeout = 300_000 }: { timeout?: number } = {}) => Effect.gen(function* () {
    const token = redacted && Redacted.value(redacted);
    const refused = (why: string, status?: number) => {
      const message = `${method} ${path}: ${why}`.replaceAll(/[\r\n]+/g, " ");
      const safe = token ? message.replaceAll(token, "***") : message;
      return new ExecutorRequestError(status === undefined ? { message: safe } : { message: safe, status });
    };
    if (readOnly && method.toUpperCase() !== "GET") {
      return yield* refused("check only reports; only GET is allowed");
    }

    if (!path.startsWith("/") || path.startsWith("//")) {
      return yield* refused("an Executor request takes a path starting with /, not an address");
    }
    const target = yield* Effect.try({ try: () => new URL(`${url}${path}`), catch: error => refused(error instanceof Error ? error.message : String(error)) });

    if (target.origin !== origin) {
      return yield* refused("the path leaves the office's Executor");
    }
    const verb = method.toUpperCase();

    if (!HttpMethod.isHttpMethod(verb)) {
      return yield* refused("not an HTTP method");
    }
    const request = HttpClientRequest.make(verb)(target, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    const http = yield* HttpClient.HttpClient;

    const { status, text } = yield* http.execute(body === undefined ? request : HttpClientRequest.bodyText(request, JSON.stringify(body), "application/json")).pipe(
      Effect.flatMap(response => Effect.map(response.text, text => ({ status: response.status, text }))),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.catchTag("HttpClientError", error => Effect.fail(refused(error.reason.cause instanceof Error ? error.reason.cause.message : error.message))),
      Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(refused(`Executor didn't answer within ${timeout} ms`)) }),
    );

    if (status >= 300 && status < 400) {
      return yield* refused(`HTTP ${status}: Executor redirected the request, which is refused`, status);
    }
    if (override && path === "/api/context" && (status === 401 || status === 403)) {
      return yield* refused("Executor refused EXECUTOR_TOKEN; unset it to use or recover the local key", status);
    }
    if (status < 200 || status >= 300) {
      return yield* refused(`HTTP ${status} ${text}`, status);
    }
    if (path === "/health" || !text) {
      return null;
    }
    const answer = isJson(text);
    return Result.isFailure(answer) ? yield* refused("expected JSON (contents withheld)") : answer.success;
  }).pipe(Effect.provide(FetchHttpClient.layer));
}
