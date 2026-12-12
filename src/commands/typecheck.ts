import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { Command } from "effect/cli";
import { ChildProcess } from "effect/process";
import { OfficeError } from "../office-error.ts";
import { readManifest } from "../project/policy.ts";
import { Invocation, OfficeFlag } from "./invocation.ts";

export const typecheck = Effect.fn("project.typecheck")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const compiler = join(dir, "node_modules/typescript");
  const manifest = Effect.fnUntraced(function* (folder: string) {
    const file = join(folder, "package.json");
    return yield* Effect.fromResult(readManifest(yield* fs.readFileString(file), file));
  });
  const requested = (yield* manifest(dir)).devDependencies?.typescript;
  if (!requested || !(yield* fs.exists(join(compiler, "package.json"))) ||
      (yield* manifest(compiler)).version !== requested) {
    return yield* new OfficeError({ message: "Pin typescript in devDependencies and run office install --resolve" });
  }
  for (const project of ["tsconfig.json", "tsconfig.plugins.json"]) {
    if (project === "tsconfig.plugins.json" && !(yield* fs.exists(join(dir, project)))) {
      continue;
    }
    const child = yield* ChildProcess.make(join(dir, "node_modules/.bin/tsc"), ["--noEmit", "-p", project], {
      cwd: dir, stdin: "ignore", stdout: "inherit", stderr: "inherit", detached: false,
    });
    if (Number(yield* child.exitCode) !== 0) {
      return yield* new OfficeError({ message: `Typecheck failed for ${project}` });
    }
  }
}, Effect.scoped, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

export const typecheckCommand = Command.make("typecheck", {}, () => Effect.gen(function* () {
  const { projectDir } = yield* Invocation;
  if (!projectDir) {
    return yield* new OfficeError({ message: "typecheck requires an installed office project" });
  }
  yield* typecheck(projectDir);
})).pipe(
  Command.withDescription("check the owner and plugin TypeScript programs without evaluating office.ts"),
  Command.withGlobalFlags([OfficeFlag]),
);
