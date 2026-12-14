#!/usr/bin/env -S -u BUN_OPTIONS -u NODE_OPTIONS -u NODE_PATH bun --no-install --no-env-file --config=/dev/null
import { isAbsolute, resolve } from "node:path";
import { Console, Effect, FileSystem, Result } from "effect";

import { commandWords } from "../command-table.ts";
import { cliLayer } from "../lib/services.ts";
import { OfficeError } from "../office-error.ts";
import { discoverProject, installProject, launcherProtocols, verifyInstallation } from "../project/install.ts";
import { fullCommit, projectPolicy } from "../project/policy.ts";
import { readReceipt } from "../project/receipt.ts";
import { version } from "../tool.ts";
import { bootstrap, installationRoot, launcherHelp, usage } from "./bootstrap.ts";
import { invoke, runProject, workerFlag } from "./worker.ts";
import { application, problem } from "./records.ts";
import { down } from "../commands/launcher/recovery.ts";
import { passiveRead, status as showStatus } from "../commands/launcher/status.ts";
import { release } from "../commands/launcher/units.ts";

const recordedRoot = Effect.fnUntraced(function* (office?: string) {
  return office === undefined ? yield* discoverProject(process.cwd()) : yield* (yield* FileSystem.FileSystem).realPath(office);
});

const main = Effect.fn("launcher.main")(function* (args: Array<string>) {
  if (args[0] === workerFlag) {
    const [, dir, ...words] = args;
    if (!dir) {
      return yield* new OfficeError({ message: "Missing worker directory" });
    }
    const route = commandWords(words);
    if (Result.isFailure(route)) {
      return yield* problem(route.failure);
    }
    const [action] = route.success.words;
    // Shutdown checks each started owner's binding, even after an incomplete publication.
    const shutdown = action === "applied" && route.success.words.length === 2 && route.success.words[1] === "down";
    const applied = shutdown ? yield* readReceipt(dir) : action === "applied" || action === "up" ? yield* application(dir) : undefined;
    const installed = yield* verifyInstallation(dir, applied);
    if (applied && installed.coreRevision !== applied.coreRevision) {
      return yield* problem("Installed core differs from the applied revision; run office sync");
    }
    return yield* invoke(installed, words);
  }
  const line = commandWords(args);
  if (Result.isFailure(line)) {
    return yield* new OfficeError({ message: line.failure });
  }
  const { office, words } = line.success;
  if (office === "") {
    return yield* new OfficeError({ message: "--office needs a folder" });
  }
  const [first, second] = words;
  if (first === "--version" && words.length === 1) {
    yield* Console.log(`${yield* version()} · Bun ${Bun.version} · launcher protocols: ${launcherProtocols.join(", ")}`);
    return 0;
  }
  if (first === "init" || first === "install" || first === "update" || first === "packages") {
    return yield* bootstrap(first === "update" ? args : words, office);
  }
  const rootHelp = !words.length || (words.length === 1 && ["--help", "-h", "help"].includes(first));
  const options = words.includes("--") ? words.slice(0, words.indexOf("--")) : words;
  const help = rootHelp || options.includes("--help") || options.includes("-h");
  const action = first === "--verbose" ? second : first;
  const read = action === "settings" || action === "env" || (action === "executor" && words.includes("token"));
  const releasing = action === "sync" && options.includes("--release-machine");
  if (read || releasing || action === "down" || action === "status") {
    if (help) {
      yield* Console.log(usage);
      return 0;
    }
    if (action === "env" && (!office || !isAbsolute(office))) {
      return yield* problem("env host-service requires --office <absolute folder>");
    }
    if (releasing && options.includes("--packages")) {
      return yield* problem("--packages and --release-machine each choose what sync does: give one at most\nsee office sync --help");
    }
    const dir = yield* recordedRoot(office);
    const flags = words.filter(word => word !== "--verbose");
    if (read) {
      yield* passiveRead(dir, flags);
    } else if (releasing && flags.length === 2) {
      yield* release(dir);
    } else if (action === "down" && flags.length === 1) {
      yield* down(dir);
    } else if (action === "status" && (flags.length === 1 || (flags.length === 2 && flags[1] === "--json"))) {
      yield* showStatus(dir, flags[1] === "--json");
    } else {
      return yield* problem(`Unexpected options for ${action}`);
    }
    return 0;
  }
  if (action === "applied" && !office) {
    return yield* problem("applied requires --office <dir>");
  }
  if (action === "applied" || action === "up") {
    if (action === "up" && help) {
      yield* Console.log("Usage: office up [--upgrade] [--verbose]\n\nStart the synced services. Use --upgrade to apply pending upgrades and managed restarts.");
      return 0;
    }
    const command = first === "--verbose" ? [...words.slice(1), "--verbose"] : words;
    return yield* runProject(yield* recordedRoot(office), command);
  }
  const setup = action === "setup" && !help;
  // Inspection may name a project from outside it. Resolve the caller's folder before the worker starts in /.
  const inspect = first === "opencode" && second === "inspect" && office === undefined;
  const index = words[2] === "--" ? 3 : 2;
  const folder = inspect && (index === 3 || !words[index]?.startsWith("-")) ? resolve(words[index] ?? ".") : undefined;
  const search = setup ? installationRoot(office) : discoverProject(office ?? folder ?? process.cwd(), office !== undefined);
  const found = yield* Effect.result(search);
  if (Result.isFailure(found)) {
    if (help) {
      yield* Console.log(usage);
    }
    if (rootHelp && office === undefined) {
      return 0;
    }
    if (folder !== undefined) {
      return yield* problem("inspect requires an existing folder inside an Office project");
    }
    return yield* found.failure;
  }
  const dir = found.success;
  if (setup) {
    yield* installProject(dir, { installDeps: options.includes("--install-deps") });
  }
  if (action === "refresh" && !help) {
    if (words.some(word => word !== "refresh" && word !== "--verbose") || words.filter(word => word === "refresh").length !== 1) {
      return yield* problem("Usage: office refresh [--verbose]");
    }
    const policy = yield* projectPolicy(dir);
    if ([...policy.git.values()].some(source => !fullCommit.test(source.ref))) {
      yield* installProject(dir, { update: [] });
    }
  }
  const status = yield* runProject(dir, folder ? [...words.slice(0, index), folder, ...words.slice(index + 1)] : args);
  if (status !== 0 && help) {
    yield* Console.log(usage);
  } else if (rootHelp) {
    yield* Console.log(`\n${launcherHelp}`);
  }
  return status;
});

// The parent forwards signals while the worker runs; the runtime must not intercept them.
process.exitCode = await Effect.runPromise(main(process.argv.slice(2)).pipe(
  Effect.provide(cliLayer),
  Effect.catch(error => Console.error(`office: ${error.message}`).pipe(Effect.as(1))),
));
