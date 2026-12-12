import { join } from "node:path";

import { Effect, Redacted } from "effect";
import { Base64 } from "effect/encoding";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { OfficeError, readEnvFile } from "../../office.ts";
import type { Office } from "../../office.ts";

/** A JSON body to send, and how long to wait for the answer (10 seconds unless set). */
export type OpenCodeRequestOptions = { body?: unknown; timeoutMs?: number };

/** The server's answer: its status and its body, read within the request's time. */
export type OpenCodeAnswer = { status: number; ok: boolean; body: string; server: string };

/** Contact the office's running OpenCode server at its configured address. */
export const requestOpenCode = Effect.fn("opencode.request")(function* (office: Office, method: "GET" | "POST" | "DELETE", path: string, options: OpenCodeRequestOptions = {}) {
  if (office.opencode === undefined) {
    return yield* new OfficeError({ message: "no OpenCode server configured; set opencode.server in Standard() in office.ts" });
  }
  const server = office.opencode.url;
  const secrets = join(office.state, "secrets.env");
  const password = (yield* readEnvFile(secrets)).OPENCODE_PASSWORD;

  if (!password) {
    return yield* new OfficeError({ message: `no OPENCODE_PASSWORD in ${secrets}` });
  }

  const authorization = Redacted.make(`Basic ${Base64.encode(`opencode:${password}`)}`);
  const url = new URL(path, server);
  const request = HttpClientRequest.make(method)(url, { headers: { authorization: Redacted.value(authorization) } });
  const client = yield* HttpClient.HttpClient;

  const answer = yield* (options.body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, options.body)).pipe(
    client.execute,
    Effect.flatMap((response) => Effect.map(response.text, (body) => ({ status: response.status, ok: response.status >= 200 && response.status < 300, body, server }))),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.catchTag("HttpClientError", () => Effect.fail(new OfficeError({ message: `OpenCode isn't answering at ${server}` }))),
    Effect.timeoutOrElse({
      duration: options.timeoutMs ?? 10_000,
      orElse: () => Effect.fail(new OfficeError({
        message: options.timeoutMs === undefined ? `OpenCode isn't answering at ${server}` : `OpenCode at ${server} did not answer ${method} ${url.pathname} within ${Math.round(options.timeoutMs / 1000)}s`,
      })),
    }),
  );

  if (answer.status === 401 || answer.status === 403) {
    return yield* new OfficeError({ message: `OpenCode at ${server} refused the office's password from secrets.env` });
  }

  return answer satisfies OpenCodeAnswer;
});
