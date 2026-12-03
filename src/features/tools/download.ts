// The one way office downloads a file: over the CLI's HTTP client, following redirects, into a
// hidden folder beside its final place, checked, then renamed into place.
import { basename, dirname, join } from "node:path";

import { Effect, FileSystem, Stream } from "effect";
import type { PlatformError } from "effect/PlatformError";
import * as Digest from "effect/crypto/Digest";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import { OfficeError } from "../../office.ts";

/** How long a download may take. */
const downloadTimeoutMs = 600_000;

/** What went wrong with a request, in the words of the fetch underneath when it has them. */
export function transportFailure(error: HttpClientError.HttpClientError): string {
  return "cause" in error.reason && error.reason.cause instanceof Error ? error.reason.cause.message.trim() : error.message;
}

/** Runs `read` on the answer to a GET of `url`; `what` names the file in a failure. */
function fetched<A, R>(url: string, what: string, read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, HttpClientError.HttpClientError | PlatformError, R>) {
  return Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(HttpClientRequest.get(url, { headers: { "user-agent": "office" } }));

    if (response.status < 200 || response.status >= 300) {
      return yield* new OfficeError({ message: `downloading ${what} answered HTTP ${response.status}` });
    }

    return yield* read(response);
  }).pipe(
    Effect.catchTag("HttpClientError", (error) => Effect.fail(new OfficeError({ message: `couldn't download ${what}: ${transportFailure(error)}` }))),
    Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: `couldn't download ${what}: ${error.message}` }))),
    Effect.timeoutOrElse({ duration: downloadTimeoutMs, orElse: () => Effect.fail(new OfficeError({ message: `couldn't download ${what}: no answer within ${downloadTimeoutMs / 60_000} minutes` })) }),
  );
}

/** The bytes at `url`, for a small file such as a checksum list; `what` names it in a failure. */
export const downloadBytes = (url: string, what: string) =>
  fetched(url, what, (response) => Effect.map(response.arrayBuffer, (buffer) => new Uint8Array(buffer))).pipe(Effect.withSpan("download.bytes"));

export type DownloadOptions<E, R> = {
  /** Names the file in a failure. */
  what: string;
  mode: number;
  /** The SHA-256 the file must have, in hex, and the failure when it has another. */
  sha256?: { expected: string; mismatch: (actual: string) => OfficeError };
  /** Runs on the downloaded file, under its final name in a hidden folder, before it is moved into place. */
  check?: (staged: string) => Effect.Effect<void, E, R>;
};

/**
 * Downloads `url` to `path`: streamed into a hidden folder beside it (the same filesystem, so the
 * final rename is atomic), checked against `sha256` and by `check`, then renamed over `path`.
 * Any failure leaves `path` as it was; the hidden folder is removed whatever the outcome.
 */
export function downloadFile<E = never, R = never>(url: string, path: string, { what, mode, sha256, check }: DownloadOptions<E, R>) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    yield* fs.makeDirectory(dirname(path), { recursive: true });

    // The staged file keeps the final basename: mise is a multicall binary that reads its own name.
    const staging = yield* fs.makeTempDirectory({ directory: dirname(path), prefix: `.${basename(path)}-` });
    const staged = join(staging, basename(path));

    yield* Effect.gen(function* () {
      yield* fetched(url, what, (response) => response.stream.pipe(Stream.run(fs.sink(staged, { flag: "wx", mode }))));

      if (sha256 !== undefined) {
        const actual = yield* fileSha256(staged);

        if (actual !== sha256.expected) {
          return yield* sha256.mismatch(actual);
        }
      }

      if (check !== undefined) {
        yield* check(staged);
      }

      yield* fs.rename(staged, path);
    }).pipe(Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)));
  }).pipe(Effect.withSpan("download.file"));
}

/** The SHA-256 of `bytes`, as lowercase hex. */
export const sha256Hex = (bytes: Uint8Array) => Digest.Digest.use((digest) => digest.digestHex(Digest.sha256, bytes)).pipe(Effect.provide(Digest.layerWebCrypto));

/** The SHA-256 of the file at `path`, as lowercase hex. */
export const fileSha256 = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* sha256Hex(yield* fs.readFile(path));
});
