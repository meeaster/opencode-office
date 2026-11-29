// `office pair`: a one-time link that connects the OpenCode desktop app or a browser to the
// office's OpenCode server. It asks the running server for a pairing code (POST /api/pair with the
// office's password) and prints the server's connect link. The same in both modes; it never
// changes the server's settings, and nothing listens beyond 127.0.0.1.
import { Console, Effect, Option, Schema } from "effect";
import { Command, Flag } from "effect/cli";

import { commandOffice, inReader, OfficeFlag } from "./invocation.ts";

import { type Office, OfficeError } from "../office.ts";
import { requestOpenCode } from "../features/opencode/opencode-request.ts";
import { httpClient } from "../lib/http.ts";
import { openDecodeOptions } from "../parse.ts";

const Pairing = Schema.fromJsonString(Schema.Struct({ code: Schema.String, expires_in: Schema.Number }));

export const pair = Effect.fn("pair.link")(function* (office: Office, origin: string | undefined) {
  const answer = yield* requestOpenCode(office, "POST", "/api/pair");

  if (!answer.ok) return yield* new OfficeError({ message: `OpenCode at ${answer.server} answered HTTP ${answer.status} to a pairing request` });

  const pairing = yield* Schema.decodeUnknownEffect(Pairing)(answer.body, openDecodeOptions).pipe(
    Effect.mapError(() => new OfficeError({ message: `OpenCode at ${answer.server} answered a pairing request in an unexpected shape` })),
  );

  const link = new URL(`/auth/connect/${pairing.code}`, origin ?? answer.server).href;
  const minutes = Math.round(pairing.expires_in / 60);

  return `Open this link in a browser, or paste it into the OpenCode app's server address. It works once and expires in ${minutes} minutes; the app keeps its sign-in until the office's OpenCode password changes.\n\n  ${link}`;
});

export const pairCommand = Command.make(
  "pair",
  { origin: Flag.String("origin").pipe(Flag.withMetavar("url"), Flag.withDescription("the address the link uses in place of the server's"), Flag.optional) },
  ({ origin }) => inReader(Effect.gen(function* () {
    const office = yield* commandOffice;

    yield* Console.log(yield* pair(office, Option.getOrUndefined(origin)));
  }).pipe(Effect.provide(httpClient))),
).pipe(
  Command.withDescription("print a one-time link that connects the OpenCode app or a browser"),
  Command.withGlobalFlags([OfficeFlag]),
);
