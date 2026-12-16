import { createConnection } from "node:net";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Config, Effect, FileSystem } from "effect";
import { ChildProcess } from "effect/process";
import { PackageError } from "@office/core/sdk";
import { verifiedInfo } from "./request.ts";
import type { ServerAddress } from "./request.ts";

export const host = (hostname: string) => hostname === "localhost" ? "127.0.0.1" : hostname.replaceAll(/^\[|\]$/g, "");

export function occupied(url: URL) {
  return Effect.callback<boolean>(resume => {
    const socket = createConnection({ host: host(url.hostname), port: Number(url.port || 80), timeout: 1500 });
    const done = (taken: boolean) => { socket.destroy(); resume(Effect.succeed(taken)); };
    socket.on("connect", () => done(true)).on("timeout", () => done(true)).on("error", (error: NodeJS.ErrnoException) => done(error.code !== "ECONNREFUSED"));
    return Effect.sync(() => socket.destroy());
  });
}

export const unmanaged = Effect.fnUntraced(function* (server: ServerAddress) {
  const { pid, name } = yield* verifiedInfo(server);
  const fs = yield* FileSystem.FileSystem;
  const groups = yield* fs.readFileString(`/proc/${pid}/cgroup`);
  const paths = groups.split("\n").filter(line => /^(0:|\d+:name=systemd):\//.test(line));
  if (!paths.length) {
    return yield* new PackageError({ message: `cannot determine systemd ownership of PID ${pid}` });
  }
  // The user manager contains ordinary terminal scopes as well as service units.
  for (const path of paths) {
    const owner = path.split("/").find(part => part.endsWith(".service") && !/^user@\d+\.service$/.test(part));
    if (owner) {
      return yield* new PackageError({ message: `OpenCode PID ${pid} belongs to ${owner}; refusing to stop it` });
    }
  }
  return { pid, name };
}, (effect, server) => Effect.mapError(effect, error => new PackageError({
  message: `cannot take over the listener at ${server.url}: ${error.message}; stop its supervisor and listener before running office up`,
})));

export const takeover = Effect.gen(function* () {
  const url = yield* Config.String("OFFICE_SERVER_URL");
  const hostname = yield* Config.String("OFFICE_SERVER_HOST");
  if (!(yield* occupied(new URL(url)))) {
    return;
  }
  const { pid, name } = yield* unmanaged({ url, listen_host: hostname === "0.0.0.0" ? hostname : undefined });
  // Native stop reads the PID afresh. Pin its target even if another unit registers meanwhile.
  const fs = yield* FileSystem.FileSystem;
  const state = yield* fs.makeTempDirectoryScoped({ prefix: "office-opencode-" });
  yield* fs.makeDirectory(join(state, "opencode"));
  yield* fs.writeFileString(join(state, "opencode", name), JSON.stringify({ pid, url }));
  const binary = join(yield* Config.String("HOME"), ".opencode/bin/opencode");
  const child = yield* ChildProcess.make(binary, ["service", "stop"], {
    env: { XDG_STATE_HOME: state }, extendEnv: true, detached: false, stdin: "ignore", stderr: "inherit",
  });
  if ((yield* child.exitCode) !== 0) {
    return yield* new PackageError({ message: `opencode service stop failed for PID ${pid}` });
  }
}).pipe(Effect.scoped);

if (import.meta.main) {
  await Effect.runPromise(takeover.pipe(Effect.provide(BunServices.layer)));
}
