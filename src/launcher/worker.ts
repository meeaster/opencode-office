import { constants } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Effect, FileSystem, Stdio, Stream } from "effect";
import { ChildProcess } from "effect/process";

import { divertStdout, resultDescriptor } from "../command-stdout.ts";
import { path } from "../lib/env.ts";
import { OfficeError } from "../office-error.ts";
import type { Installation } from "../project/receipt.ts";
import { buildCommit, toolPath } from "../tool.ts";

export const workerFlag = "--office-project-worker";

const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

function forward(pid: number) {
  return signals.map(signal => {
    const send = () => {
      try {
        process.kill(pid, signal);
      } catch {
        // The child already exited.
      }
    };
    process.once(signal, send);
    return () => process.off(signal, send);
  });
}

const platformFailure = (error: { message: string }) => Effect.fail(new OfficeError({ message: error.message }));

/** Keep terminal descriptors intact. Only fd 4 is buffered until the worker succeeds. */
export const runProject = Effect.fn("launcher.runProject")(function* (dir: string, args: ReadonlyArray<string>, argumentDirectory: string = process.cwd()) {
  const prefix = Bun.isStandaloneExecutable ? [] : ["--no-install", "--no-env-file", "--config=/dev/null", toolPath("src/launcher/main.ts")];
  const env = { ...process.env };
  env.OFFICE_CALLER_DIR = process.cwd();
  env.OFFICE_ARGUMENT_DIR = argumentDirectory;
  for (const key of ["BUN_OPTIONS", "NODE_OPTIONS", "NODE_PATH", "BUN_INSTALL_CACHE_DIR", "BUN_CONFIG_PREFER", "BUN_CONFIG_REGISTRY"]) {
    delete env[key];
  }
  env.PATH = (yield* path).split(":").filter(isAbsolute).map(part => resolve(part))
    .filter(part => !part.startsWith(dir + "/") && part !== dir && !part.includes("/node_modules/")).join(":");
  const child = yield* ChildProcess.make(process.execPath, [...prefix, workerFlag, dir, ...args], {
    cwd: "/",
    env,
    detached: false,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    additionalFds: { [`fd${resultDescriptor}`]: { type: "output" } },
  });
  yield* Effect.acquireRelease(Effect.sync(() => forward(child.pid)), stops => Effect.sync(() => {
    for (const stop of stops) {
      stop();
    }
  }));
  const exit = child.exitCode.pipe(Effect.map(Number), Effect.catchTag("PlatformError", error => {
    // The platform spawner gives us the terminating signal only in the wrapped error.
    const signal = /receipt of signal: '(\w+)'/.exec(error.cause instanceof Error ? error.cause.message : "")?.[1];
    const number = Object.entries(constants.signals).find(([name]) => name === signal)?.[1];
    return number === undefined ? Effect.fail(error) : Effect.succeed(128 + number);
  }));
  const [status, bytes] = yield* Effect.all([exit, Stream.mkUint8Array(child.getOutputFd(resultDescriptor))], { concurrency: 2 });
  if (status === 0 && bytes.length) {
    yield* Stream.make(bytes).pipe(Stream.run((yield* Stdio.Stdio).stdout()));
  }
  return status;
}, Effect.scoped, Effect.catchTag("PlatformError", platformFailure));

type InstalledCli = {
  main(input: { dir: string; args: Array<string>; launcherRevision?: string }, verified?: { protocol: 1; installation: Installation }): Promise<number>;
};

function isCli(value: unknown): value is InstalledCli {
  return typeof value === "object" && value !== null && "main" in value && typeof value.main === "function";
}

const failed = (error: unknown) => new OfficeError({ message: error instanceof Error ? error.message : String(error) });

/** Called in the fresh worker only, after the installation and protocol check. */
export const invoke = Effect.fn("launcher.invoke")(function* (installation: Installation, args: Array<string>) {
  const dir = installation.root;
  const fs = yield* FileSystem.FileSystem;
  const restore = yield* divertStdout;
  const folder = yield* fs.realPath(join(dir, "node_modules/@office/core"));
  const resolved = yield* Effect.try({
    try: () => Bun.resolveSync("@office/core/cli", dir),
    catch: () => new OfficeError({ message: "Cannot resolve @office/core/cli; run office install" }),
  });
  const entry = yield* fs.realPath(resolved);
  if (folder !== installation.collections.find(target => target.name === "@office/core")?.folder || !entry.startsWith(folder + "/")) {
    return yield* new OfficeError({ message: "@office/core/cli resolves outside the installed core; run office install" });
  }
  const cli: unknown = yield* Effect.tryPromise({ try: () => import(entry), catch: failed });
  if (!isCli(cli)) {
    return yield* new OfficeError({ message: "@office/core/cli must export main({ dir, args })" });
  }
  const launcherRevision = args.includes("plan") ? (yield* buildCommit()).sha : undefined;
  yield* restore;
  const status = yield* Effect.tryPromise({
    try: () => cli.main({ dir, args, launcherRevision }, { protocol: 1, installation }),
    catch: failed,
  });
  if (!Number.isInteger(status) || status < 0 || status > 255) {
    return yield* new OfficeError({ message: "@office/core/cli returned an invalid exit status" });
  }
  return status;
}, Effect.catchTag("PlatformError", platformFailure));
