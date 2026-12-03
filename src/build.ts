// Compiles `office` into one executable that carries the template, the built-in packages and the
// base compose file. `bun src/build.ts` writes target/office; with --install it also
// installs it as ~/.local/bin/office. With --prerelease <id> the version becomes <version>-<id>,
// as the release workflow builds it.
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Console, Effect, FileSystem } from "effect";

import manifest from "../package.json";
import { home } from "./lib/env.ts";
import { assets, bundledPlugins, bundlePlugin, builtinPackages, checkoutCommit, shippedFile, toolFiles } from "./tool.ts";

const root = resolve(import.meta.dir, "..");

/**
 * How the compiled office runs. It installs nothing on import, and it ignores the bunfig.toml and
 * .env of the folder it runs in, which a compiled executable otherwise reads: a folder's preload
 * script would run, and its variables apply, before office's own code. It reads package.json
 * files, so one package's import of another follows that package's `exports`.
 */
export const runtime = { execArgv: ["--no-install"], autoloadBunfig: false, autoloadDotenv: false, autoloadPackageJson: true };

/** Compiles the CLI from this checkout into `outfile`, stamped with `version` and the checkout's commit. */
export const compile = Effect.fn("build.compile")(function* (outfile: string, version = manifest.version) {
  const fs = yield* FileSystem.FileSystem;

  // The built-in packages as offices hold them, staged to be embedded as `packages`: the files that
  // ship, with a bundled plugin's sources replaced by its one built plugin/index.js. Each build stages
  // in its own folder, so builds running at once (parallel test files) never share one.
  yield* fs.makeDirectory(join(root, "target"), { recursive: true });
  const staged = join(yield* fs.makeTempDirectoryScoped({ directory: join(root, "target"), prefix: "stage-" }), "packages");

  for (const name of yield* builtinPackages()) {
    for (const file of yield* toolFiles(`packages/${name}`)) {
      if (!shippedFile(file)) {
        continue;
      }
      yield* fs.makeDirectory(dirname(join(staged, name, file)), { recursive: true });
      yield* fs.copyFile(join(root, "packages", name, file), join(staged, name, file));
    }
  }

  for (const name of bundledPlugins) {
    yield* fs.remove(join(staged, name, "plugin"), { recursive: true });
    yield* fs.makeDirectory(join(staged, name, "plugin"));
    yield* fs.writeFileString(join(staged, name, "plugin/index.js"), yield* bundlePlugin(name));
  }

  const commit = yield* checkoutCommit();

  const result = yield* Effect.promise(() => Bun.build({
    entrypoints: [join(root, "src/cli.ts")],
    // Bytecode spares every start parsing the bundle, all of effect included, which definitions
    // share; Bun compiles it for ESM only without splitting.
    format: "esm",
    bytecode: true,
    compile: { outfile, ...runtime, assets: [...assets.map((path) => join(root, path)), staged] },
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
