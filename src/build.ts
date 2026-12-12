// The launcher embeds the starter. Package code comes from the installed project.
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem } from "effect";

import manifest from "../package.json";
import { starterFiles } from "./launcher/init.ts";
import { home } from "./lib/env.ts";
import { checkoutCommit } from "./tool.ts";

const root = resolve(import.meta.dir, "..");

/**
 * How the compiled office runs. It installs nothing on import, and it ignores the bunfig.toml and
 * .env of the folder it runs in, which a compiled executable otherwise reads: a folder's preload
 * script would run, and its variables apply, before office's own code. It reads package.json
 * files, so one package's import of another follows that package's `exports`.
 */
export const runtime = { execArgv: ["--no-install"], autoloadBunfig: false, autoloadDotenv: false, autoloadPackageJson: true };

const starterAssets = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const stage = yield* fs.makeTempDirectoryScoped({ directory: join(root, "target"), prefix: "stage-" });
  for (const file of (yield* starterFiles()).values()) {
    const target = join(stage, file);
    yield* fs.makeDirectory(dirname(target), { recursive: true });
    yield* fs.copyFile(join(root, file), target);
  }
  return [join(stage, "template")];
});

/** Compiles the CLI from this checkout into `outfile`, stamped with `version` and the checkout's commit. */
export const compile = Effect.fn("build.compile")(function* (outfile: string, version = manifest.version) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(join(root, "target"), { recursive: true });
  const embedded = yield* starterAssets();
  const commit = yield* checkoutCommit();

  const result = yield* Effect.promise(() => Bun.build({
    entrypoints: [join(root, "src/launcher/main.ts")],
    format: "esm",
    bytecode: true,
    compile: { outfile, ...runtime, assets: embedded },
    define: { OFFICE_COMMIT: JSON.stringify(commit), OFFICE_VERSION: JSON.stringify(version) },
  }));

  if (!result.success) {
    return yield* Effect.die(new AggregateError(result.logs, "bun build failed"));
  }
}, Effect.scoped);

if (import.meta.main) {
  const { values: flags } = parseArgs({ options: { install: { type: "boolean" }, prerelease: { type: "string" } } });

  BunRuntime.runMain(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const outfile = join(root, "target/office");

    yield* compile(outfile, flags.prerelease === undefined ? manifest.version : `${manifest.version}-${flags.prerelease}`);
    yield* Console.log(`built ${outfile}`);

    if (flags.install) {
      // Copied beside the target and renamed over it, so a running `office` (or the symlink an
      // older install left) is replaced in one step.
      const installed = join(yield* home, ".local/bin/office");

      yield* fs.copyFile(outfile, `${installed}.new`);
      yield* fs.rename(`${installed}.new`, installed);
      yield* Console.log(`installed ${installed}`);
    }
  }).pipe(Effect.provide(BunServices.layer)));
}
