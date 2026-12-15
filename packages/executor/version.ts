import { join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import { PackageError } from "@office/core/sdk";
import { publishFile } from "./publish-file.ts";

const Compose = Schema.Struct({ services: Schema.Struct({ executor: Schema.Struct({ image: Schema.String }) }) });
const version = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/;
const invalid = () => new PackageError({ message: "expected a version and SHA-256 digest on the Executor image in compose.yaml" });

const imageVersion = Effect.fnUntraced(function* (compose?: string) {
  if (compose === undefined) {
    return yield* new PackageError({ message: "no Compose definition was selected for Executor" });
  }
  const document = yield* Effect.try({ try: () => Bun.YAML.parse(compose), catch: invalid });
  const { services } = yield* Schema.decodeUnknownEffect(Compose)(document).pipe(Effect.mapError(invalid));
  const tag = /:([^:@]+)@sha256:[a-f0-9]{64}$/.exec(services.executor.image)?.[1];
  if (!tag || !version.test(tag)) {
    return yield* invalid();
  }
  return tag;
});

type Definition = { machineData: string; compose?: string };

export const guardVersion = Effect.fn("executor.guardVersion")(function* ({ machineData, compose }: Definition) {
  const tag = yield* imageVersion(compose);
  const path = join(machineData, "highest-version");
  const fs = yield* FileSystem.FileSystem;
  const highest = yield* fs.readFileString(path).pipe(
    Effect.map(text => text.trim()),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
  );
  if (highest !== undefined) {
    if (!version.test(highest)) {
      return yield* new PackageError({ message: `invalid version in ${path}` });
    }
    if (Bun.semver.order(tag, highest) < 0) {
      return yield* new PackageError({ message: `this machine's Executor data was written by ${highest}; the selected executor package pins ${tag}. Update @office/core or your executor package to one that pins at least ${highest}` });
    }
  }
});

export const recordVersion = Effect.fn("executor.recordVersion")(function* ({ machineData, compose }: Definition) {
  const tag = yield* imageVersion(compose);
  yield* publishFile(join(machineData, "highest-version"), `${tag}\n`);
});
