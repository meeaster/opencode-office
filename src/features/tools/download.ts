import { Effect, FileSystem, Stream } from "effect";
import * as Digest from "effect/crypto/Digest";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { OfficeError } from "../../office.ts";

/** How long a download may take. */
const downloadTimeoutMs = 600_000;

/** What went wrong with a request, in the words of the fetch underneath when it has them. */
export function transportFailure(error: HttpClientError.HttpClientError): string {
  return "cause" in error.reason && error.reason.cause instanceof Error ? error.reason.cause.message.trim() : error.message;
}

/**
 * Streams the file at `url`, following redirects, into a new file at `path` made with `flag` and
 * `mode`; `what` names it in a failure. The caller removes `path` whatever the outcome.
 */
export const downloadTo = Effect.fnUntraced(function* (url: string, what: string, path: string, options: { flag: "w" | "wx"; mode: number }) {
  const client = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;

  yield* Effect.gen(function* () {
    const response = yield* client.execute(HttpClientRequest.get(url, { headers: { "user-agent": "office" } }));

    if (response.status < 200 || response.status >= 300) return yield* new OfficeError({ message: `downloading ${what} answered HTTP ${response.status}` });

    yield* response.stream.pipe(Stream.run(fs.sink(path, options)));
  }).pipe(
    Effect.catchTag("HttpClientError", (error) => Effect.fail(new OfficeError({ message: `couldn't download ${what}: ${transportFailure(error)}` }))),
    Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: `couldn't download ${what}: ${error.message}` }))),
    Effect.timeoutOrElse({ duration: downloadTimeoutMs, orElse: () => Effect.fail(new OfficeError({ message: `couldn't download ${what}: no answer within ${downloadTimeoutMs / 60_000} minutes` })) }),
  );
});

/** The SHA-256 of `bytes`, as lowercase hex. */
export const sha256Hex = (bytes: Uint8Array) => Digest.Digest.use((digest) => digest.digestHex(Digest.sha256, bytes)).pipe(Effect.provide(Digest.layerWebCrypto));

/** The SHA-256 of the file at `path`, as lowercase hex. */
export const fileSha256 = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* sha256Hex(yield* fs.readFile(path));
});
