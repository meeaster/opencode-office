import { homedir } from "node:os";
import { join } from "node:path";
import { Effect, FileSystem, Redacted, Schema, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { Info } from "./model.ts";
import type { OfficeInfo } from "@office/sdk";
import type { Get } from "./api.ts";

const Config = Schema.Struct({ opencode: Schema.optionalKey(Schema.Struct({
  url: Schema.String, listen_host: Schema.optionalKey(Schema.Literal("0.0.0.0")),
})) });
const Registration = Schema.fromJsonString(Schema.Struct({
  url: Schema.String, password: Schema.NonEmptyString, pid: Schema.Int,
}));

function localOrigin(value: string, listen?: string) {
  const url = URL.parse(value);
  if (url?.protocol !== "http:" || url.href !== `${url.origin}/`) {
    return undefined;
  }
  if (url.hostname === "localhost" || url.hostname === listen) {
    url.hostname = "127.0.0.1";
  }
  return ["127.0.0.1", "[::1]"].includes(url.hostname) ? url : undefined;
}

export const connection = Effect.fnUntraced(function* (office: OfficeInfo, state: string = process.env.XDG_STATE_HOME || join(homedir(), ".local/state")) {
  const fs = yield* FileSystem.FileSystem;
  const yaml = yield* fs.readFileString(join(office.dir, "office.yaml"));
  const { opencode } = yield* Schema.decodeUnknownEffect(Config)(yield* Effect.try(() => Bun.YAML.parse(yaml)));
  if (!opencode) {
    return undefined;
  }
  const url = localOrigin(opencode.url);
  if (!url) {
    return yield* Effect.fail(new Error("Invalid local address"));
  }
  const registered = yield* fs.readFileString(join(state, "opencode/service.json")).pipe(
    Effect.flatMap(Schema.decodeEffect(Registration)), Effect.orElseSucceed(() => undefined),
  );
  if (!registered || registered.pid < 2 || localOrigin(registered.url, opencode.listen_host)?.origin !== url.origin) {
    return { address: url.host };
  }
  const authorization = Redacted.make(`Basic ${Buffer.from(`opencode:${registered.password}`).toString("base64")}`);
  const get: Get = (path, signal) => fetch(url.origin + path, {
    method: "GET", headers: { authorization: Redacted.value(authorization) }, redirect: "error", signal,
  });
  return { address: url.host, pid: registered.pid, get };
}, Effect.mapError(() => new Error("Cannot verify the local service configuration")));

export const installedVersion = Effect.fnUntraced(function* (pid: number) {
  const fs = yield* FileSystem.FileSystem;
  const program = join(homedir(), ".opencode/bin/opencode");
  const executable = yield* fs.readLink(`/proc/${pid}/exe`);
  if (executable !== program && executable !== `${program} (deleted)`) {
    return undefined;
  }
  const child = yield* ChildProcess.make(program, ["--version"], {
    env: { HOME: homedir() }, stdin: "ignore", stdout: "pipe", stderr: "ignore",
  });
  const version = (yield* Stream.mkString(Stream.decodeText(child.stdout))).trim().replace(/^(?:opencode )?v?/, "");
  return (yield* child.exitCode) === 0 && Schema.is(Info.fields.version)(version) ? version : undefined;
}, Effect.scoped, Effect.timeout(1000), Effect.orElseSucceed(() => undefined));
