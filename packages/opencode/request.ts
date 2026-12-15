import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { Config, Effect, FileSystem, Layer, Redacted, Schema } from "effect";
import { Base64 } from "effect/encoding";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { PackageError } from "@office/core/sdk";
import type { OfficeInfo } from "@office/core/sdk";

export type Connection = { server: string; password: string };
const Service = Schema.fromJsonString(Schema.Struct({ url: Schema.String, password: Schema.NonEmptyString }));
export const clientLayer = Layer.merge(FetchHttpClient.layer, Layer.succeed(HttpClient.TracerPropagationEnabled, false));

const host = (name: string) => name === "localhost" ? "127.0.0.1" : name;

export const connection = Effect.fn("opencode.connection")(function* (office: Pick<OfficeInfo, "opencode">, listenHost?: "0.0.0.0") {
  if (!office.opencode) {
    return yield* new PackageError({ message: "no OpenCode server configured; set opencode.server in Standard() in office.ts" });
  }
  const home = yield* Config.String("HOME").pipe(Config.withDefault(homedir()));
  const state = yield* Config.String("XDG_STATE_HOME").pipe(Config.withDefault(join(home, ".local/state")));
  const channel = yield* Config.String("OPENCODE_CHANNEL").pipe(Config.withDefault("latest"));
  const name = ["latest", "dev", "beta", "next"].includes(channel) ? "service.json" : `service-${channel.replaceAll(/[^a-zA-Z0-9._-]/g, "-")}.json`;
  const file = join(isAbsolute(state) ? state : join(home, ".local/state"), "opencode", name);
  const fs = yield* FileSystem.FileSystem;
  const service = yield* fs.readFileString(file).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Service)),
    Effect.mapError(() => new PackageError({ message: `cannot read OpenCode credentials from ${file}; run office up` })),
  );
  const registered = URL.parse(service.url);
  const configured = new URL(office.opencode.url);
  if (!registered || registered.protocol !== configured.protocol || registered.port !== configured.port ||
      (host(registered.hostname) !== host(configured.hostname) && registered.hostname !== listenHost)) {
    return yield* new PackageError({ message: `OpenCode in ${file} is not the configured server at ${office.opencode.url}` });
  }
  return { server: configured.origin, password: service.password };
});

/** A JSON body to send, and how long to wait for the answer (10 seconds unless set). */
export type OpenCodeRequestOptions = { body?: unknown; timeoutMs?: number };

/** The server's answer: its status and its body, read within the request's time. */
export type OpenCodeAnswer = { status: number; ok: boolean; body: string; server: string };

/** Contact the office's running OpenCode server at its configured address. */
export const requestOpenCode = Effect.fn("opencode.request")(function* ({ server, password }: Connection, method: "GET" | "POST" | "DELETE", path: string, options: OpenCodeRequestOptions = {}) {
  const authorization = Redacted.make(`Basic ${Base64.encode(`opencode:${password}`)}`);
  const url = new URL(path, server);
  const request = HttpClientRequest.make(method)(url, { headers: { authorization: Redacted.value(authorization) } });
  const client = yield* HttpClient.HttpClient;

  const answer = yield* (options.body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, options.body)).pipe(
    client.execute,
    Effect.flatMap((response) => Effect.map(response.text, (body) => ({ status: response.status, ok: response.status >= 200 && response.status < 300, body, server }))),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.catchTag("HttpClientError", () => Effect.fail(new PackageError({ message: `OpenCode isn't answering at ${server}` }))),
    Effect.timeoutOrElse({
      duration: options.timeoutMs ?? 10_000,
      orElse: () => Effect.fail(new PackageError({
        message: options.timeoutMs === undefined ? `OpenCode isn't answering at ${server}` : `OpenCode at ${server} did not answer ${method} ${url.pathname} within ${Math.round(options.timeoutMs / 1000)}s`,
      })),
    }),
  );

  if (answer.status === 401 || answer.status === 403) {
    return yield* new PackageError({ message: `OpenCode at ${server} refused the service password` });
  }

  return answer satisfies OpenCodeAnswer;
});
