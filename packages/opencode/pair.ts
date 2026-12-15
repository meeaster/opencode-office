// `office opencode pair`: a one-time link that connects the OpenCode desktop app or a browser to the
// office's OpenCode server. It asks the running server for a pairing code (POST /api/pair with the
// office's password) and prints the server's connect link. The same in both modes; it never
// changes the server's settings, and nothing listens beyond 127.0.0.1.
import { Effect, Schema } from "effect";

import { PackageError } from "@office/core/sdk";
import type { Connection } from "./request.ts";
import { requestOpenCode } from "./request.ts";
import { openDecodeOptions } from "./decode.ts";

const Pairing = Schema.fromJsonString(Schema.Struct({ code: Schema.String, expires_in: Schema.Number }));

export const pair = Effect.fn("pair.link")(function* (office: Connection, origin: string | undefined) {
  const answer = yield* requestOpenCode(office, "POST", "/api/pair");

  if (!answer.ok) {
    return yield* new PackageError({ message: `OpenCode at ${answer.server} answered HTTP ${answer.status} to a pairing request` });
  }

  const pairing = yield* Schema.decodeUnknownEffect(Pairing)(answer.body, openDecodeOptions).pipe(
    Effect.mapError(() => new PackageError({ message: `OpenCode at ${answer.server} answered a pairing request in an unexpected shape` })),
  );

  const link = new URL(`/auth/connect/${pairing.code}`, origin ?? answer.server).href;
  const minutes = Math.round(pairing.expires_in / 60);

  return `Open this link in a browser, or paste it into the OpenCode app's server address. It works once and expires in ${minutes} minutes; the app keeps its sign-in until the office's OpenCode password changes.\n\n  ${link}`;
});
