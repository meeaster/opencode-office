import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { Config, Effect, FileSystem, Layer, Redacted, Schema } from "effect";
import { Base64 } from "effect/encoding";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { PackageError } from "@office/core/sdk";
import type { Settings } from "./settings.ts";

import { serverUnitName, unitState } from "./unit-state.ts";

export type Connection = { server: string; password: string };
const Service = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int.check(Schema.isGreaterThan(1)), url: Schema.String, password: Schema.NonEmptyString }));
export const clientLayer = Layer.merge(FetchHttpClient.layer, Layer.succeed(HttpClient.TracerPropagationEnabled, false));

const host = (name: string) => name === "localhost" ? "127.0.0.1" : name;

export type ServerAddress = Pick<NonNullable<typeof Settings.Type.server>, "url" | "listen_host">;
export const serviceChannel = Config.String("OPENCODE_CHANNEL").pipe(
  Config.withDefault("latest"),
  Config.map(channel => ["latest", "dev", "beta", "next"].includes(channel) ? "latest" : channel.replaceAll(/[^a-zA-Z0-9._-]/g, "-")),
);

const registration = Effect.fn("opencode.registration")(function* (server: ServerAddress | undefined, pid?: number) {
  if (!server) {
    return yield* new PackageError({ message: "no OpenCode server configured; set opencode.server in Standard() in office.ts" });
  }
  const home = yield* Config.String("HOME").pipe(Config.withDefault(homedir()));
  const state = yield* Config.String("XDG_STATE_HOME").pipe(Config.withDefault(join(home, ".local/state")));
  const channel = yield* serviceChannel;
  const name = channel === "latest" ? "service.json" : `service-${channel}.json`;
  const file = join(isAbsolute(state) ? state : join(home, ".local/state"), "opencode", name);
  const fs = yield* FileSystem.FileSystem;
  const service = yield* fs.readFileString(file).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Service)),
    Effect.mapError(() => new PackageError({ message: `cannot read OpenCode credentials from ${file}; run office up` })),
  );
  const registered = URL.parse(service.url);
  const configured = new URL(server.url);
  if ((pid !== undefined && pid !== service.pid) || !registered || registered.href !== `${registered.origin}/` || registered.protocol !== configured.protocol || registered.port !== configured.port ||
      (host(registered.hostname) !== host(configured.hostname) && registered.hostname !== server.listen_host)) {
    return yield* new PackageError({ message: `OpenCode in ${file} is not the configured server at ${server.url}` });
  }
  return { name, pid: service.pid, server: configured.origin, password: service.password };
});

export const connection = Effect.fn("opencode.connection")(function* (address: ServerAddress | undefined, pid?: number) {
  const { server, password } = yield* registration(address, pid);
  return { server, password };
});

/** Commands and checks can compare the registration to the user manager's main process. */
export const managedConnection = Effect.fn("opencode.managedConnection")(function* (name: string, server: typeof Settings.Type.server) {
  const unit = server && (yield* unitState(serverUnitName(name)));
  if (server && (unit?.state !== "active" || !unit.pid)) {
    return yield* new PackageError({ message: `${serverUnitName(name)} is not running; run office up` });
  }
  return yield* connection(server, unit?.pid);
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

export const verifiedInfo = Effect.fn("opencode.verifiedInfo")(function* (server: ServerAddress, expectedPid?: number) {
  const peer = yield* registration(server, expectedPid);
  const info = yield* requestOpenCode(peer, "GET", "/api/info", { timeoutMs: 1000 });
  const parsed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, version: Schema.optionalKey(Schema.String) })))(info.body).pipe(
    Effect.mapError(() => new PackageError({ message: `OpenCode at ${server.url} returned invalid service information` })),
  );
  if (!info.ok || parsed.pid !== peer.pid) {
    return yield* new PackageError({ message: `cannot verify OpenCode at ${server.url} as PID ${peer.pid}` });
  }
  return { ...parsed, name: peer.name };
}, Effect.provide(clientLayer));
