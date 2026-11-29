// `office secrets`: a package's generated secret, or an office-relative SOPS file, on standard output.
import { Effect, Redacted } from "effect";
import { Argument, Command } from "effect/cli";

import { packageSecret } from "../features/compose/package-services.ts";
import { decrypt } from "../features/secrets/secrets.ts";
import { plain } from "../lib/plain.ts";
import { commandOffice, inReader, OfficeFlag, write } from "./invocation.ts";

const get = Command.make(
  "get",
  { name: Argument.String("package"), key: Argument.String("key") },
  ({ name, key }) => inReader(Effect.gen(function* () {
    const office = yield* commandOffice;

    yield* write(yield* plain(() => packageSecret(office, name, key)));
  })),
).pipe(Command.withDescription("write one declared, generated package secret to stdout"));

const decryptCommand = Command.make(
  "decrypt",
  { file: Argument.String("file").pipe(Argument.withDescription("relative to the office's folder")) },
  ({ file }) => inReader(Effect.gen(function* () {
    const office = yield* commandOffice;

    yield* write(Redacted.value(yield* decrypt(office, file)));
  })),
).pipe(Command.withDescription("decrypt an office-relative SOPS JSON/YAML file to stdout as JSON"));

export const secretsCommand = Command.make("secrets").pipe(
  Command.withDescription("the office's secrets, on standard output"),
  Command.withSubcommands([get, decryptCommand]),
  Command.withGlobalFlags([OfficeFlag]),
);
