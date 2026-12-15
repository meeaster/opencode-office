// `office opencode context`: what fills a new session's context before the first message, and who
// put it there, or what filled an existing session. Never sends a generation request.
import { join, resolve } from "node:path";
import { Config, Effect, FileSystem, Option, Result } from "effect";
import { PackageError } from "@office/core/sdk";
import type { CommandInputs } from "@office/core/sdk";
import { opencode } from "../handles.ts";
import { parseArgs, usage } from "./args.ts";
import { openCodeApi } from "./api.ts";
import { freshSnapshot, installedPackages, sessionSnapshot } from "./read.ts";
import { json, text } from "./render.ts";

export { usage };

export const summary = "Estimate what fills a new session's context before you type and which package put it there, or profile an existing session (--session); sends no model request. For config and plugin files on disk use office opencode inspect; to measure with two real provider requests use office opencode context probe --model";

const failure = (message: string) => new PackageError({ message: `${message}; usage: office opencode context ${usage}` });

export const contextCommand = ({ office, entries, args }: Pick<CommandInputs, "office" | "entries" | "args">) => Effect.gen(function* () {
  const parsed = parseArgs(args);

  if (Result.isFailure(parsed)) {
    return yield* failure(parsed.failure);
  }
  const request = parsed.success;
  const fs = yield* FileSystem.FileSystem;
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""));
  const caller = Option.getOrElse(yield* Config.option(Config.String("OFFICE_CALLER_DIR")), () => office.dir);

  if (request.package !== undefined && !(yield* installedPackages(office.dir)).includes(request.package)) {
    return yield* new PackageError({ message: `${request.package} is not a package of this office` });
  }
  const directory = resolve(caller, request.kind === "fresh" ? request.directory ?? "." : ".");

  if (request.kind === "fresh" && (yield* fs.stat(directory).pipe(Effect.map(info => info.type), Effect.orElseSucceed(() => undefined))) !== "Directory") {
    return yield* new PackageError({ message: `${directory} is not a folder` });
  }
  const executable = join(home, ".opencode/bin/opencode");

  if (!(yield* fs.exists(executable).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* new PackageError({ message: `no OpenCode at ${executable}; office sync installs it` });
  }
  const configMcp = new Map(entries(opencode.config).flatMap(entry => {
    const match = /^mcp\.([^.]+)/.exec(entry.value.key);

    return match === null ? [] : [[match[1], entry.owner] as const];
  }));
  const { api, server } = yield* openCodeApi(executable);
  const snapshot = request.kind === "fresh"
    ? yield* freshSnapshot(api, server, office.dir, home, directory, request.model, configMcp)
    : yield* sessionSnapshot(path => api("GET", path), office.dir, home, request.sessionID, configMcp, server);

  return request.json ? { exact: `${json(snapshot, request)}\n` } : text(snapshot, request, home);
});
