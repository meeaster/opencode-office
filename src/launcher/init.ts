import { basename, join, resolve } from "node:path";
import { Effect, FileSystem, Schema } from "effect";

import { git } from "../git.ts";
import { machineFile } from "../machine-file.ts";
import { OfficeError } from "../office-error.ts";
import { Name } from "../schema.ts";
import { toolFiles, toolPath, toolRepository, writeToolFile } from "../tool.ts";

export const starterFiles = Effect.fn("launcher.starterFiles")(function* () {
  const files = new Map<string, string>();
  for (const file of yield* toolFiles("template/office")) {
    files.set(file, join("template/office", file));
  }
  return files;
});

export const init = Effect.fn("launcher.init")(function* (target: string, name?: string) {
  const fs = yield* FileSystem.FileSystem;
  const dir = resolve(target);
  const officeName = name ?? basename(dir).toLowerCase().replaceAll(/[^a-z0-9-]+/g, "-").replaceAll(/^-+|-+$/g, "");
  if (!Schema.is(Name)(officeName)) {
    return yield* new OfficeError({ message: "Use --name with lowercase letters, digits and dashes, starting with a letter or digit." });
  }
  if ((yield* fs.exists(dir)) && (yield* fs.readDirectory(dir)).length > 0) {
    return yield* new OfficeError({ message: `${dir} is not empty` });
  }

  const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
  for (const [file, source] of yield* starterFiles()) {
    const text = utf8.decode(yield* fs.readFile(toolPath(source)));
    yield* writeToolFile(join(dir, file), text.replaceAll("__OFFICE__", officeName).replaceAll("__OFFICE_REPOSITORY__", toolRepository));
  }
  yield* git(["init", "--quiet", "--initial-branch=main", dir]);

  return {
    dir,
    nextSteps: `Review office.ts and the @office/core Git ref in package.json. In ${dir}, run office install --resolve --install-deps --office . (it installs mise and Socket Firewall if they are missing, then pnpm from ${machineFile} behind Socket Firewall) and review and commit pnpm-lock.yaml. Then run office pin and office setup.`,
  };
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));
