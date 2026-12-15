import { join } from "node:path";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { Config, Effect, FileSystem, Option, Schema } from "effect";
import { PackageError } from "@office/core/sdk";
import type { ResolutionInputs } from "@office/core/sdk";
import { environment } from "@office/core/secrets/handles";
import { decrypt, parsed, source, toolsOf } from "@office/core/secrets/sops";
import type { UserUnitOptions } from "@office/core/systemd/handles";
import { serverConfigFile } from "./config.ts";
import { serverUnitName, unitState } from "./unit-state.ts";
import { verifiedInfo } from "./request.ts";
import type { Settings } from "./settings.ts";
import { Variable } from "./settings.ts";

type Server = NonNullable<typeof Settings.Type.server>;
const serverHome = Config.String("HOME").pipe(Config.withDefault(homedir()));
const serverIdentity = (home: string) => join(home, ".config/sops/age/keys.txt");
const probe = (server: Server, pid: number) => Effect.isSuccess(verifiedInfo(server, pid));

const host = (hostname: string) => hostname === "localhost" ? "127.0.0.1" : hostname.replaceAll(/^\[|\]$/g, "");

const NativeSettings = Schema.fromJsonString(Schema.Struct({
  disabled: Schema.optionalKey(Schema.Boolean),
  port: Schema.optionalKey(Schema.Int),
  hostname: Schema.optionalKey(Schema.String),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
}));

// OpenCode's saved service environment takes precedence over variables set by the unit.
const verifyNativeSettings = Effect.fnUntraced(function* (server: Server) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* Config.String("HOME").pipe(Config.withDefault(homedir()));
  const config = yield* Config.String("XDG_CONFIG_HOME").pipe(Config.withDefault(join(home, ".config")));
  const file = join(config || join(home, ".config"), "opencode/service.json");
  const text = yield* fs.readFileString(file).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
  if (text === undefined) {
    return;
  }
  const settings = yield* Schema.decodeUnknownEffect(NativeSettings)(text).pipe(
    Effect.mapError(() => new PackageError({ message: `${file}: invalid native service settings (contents withheld)` })),
  );
  if (settings.disabled || Object.keys(settings.env ?? {}).length) {
    return yield* new PackageError({ message: `${file}: enable the native service and remove its saved environment before running office up` });
  }
  const url = new URL(server.url);
  const hostname = settings.hostname ?? "127.0.0.1";
  const normalized = host(hostname);
  if ((settings.port ?? 49_374) !== Number(url.port || 80) || (normalized !== host(url.hostname) && normalized !== server.listen_host)) {
    return yield* new PackageError({ message: `${file}: correct the native service address to match ${url.origin} before running office up` });
  }
});

function occupied(url: URL) {
  return Effect.callback<boolean>(resume => {
    const socket = createConnection({ host: host(url.hostname), port: Number(url.port || 80), timeout: 1500 });
    const done = (taken: boolean) => { socket.destroy(); resume(Effect.succeed(taken)); };
    socket.on("connect", () => done(true)).on("timeout", () => done(true)).on("error", (error: NodeJS.ErrnoException) => done(error.code !== "ECONNREFUSED"));
    return Effect.sync(() => socket.destroy());
  });
}

export const validateServer = Effect.fnUntraced(function* ({ phase, settings: { server }, office, machineData, entries }: ResolutionInputs<typeof Settings.Type>) {
  if (phase === "check" || !server) {
    return;
  }
  const { file, names } = environment(entries);
  const allowed = Schema.is(Variable);
  const taken = Object.keys(server.env_commands ?? {});
  for (const name of names) {
    if (!allowed(name) || taken.includes(name)) {
      return yield* new PackageError({ message: `environment secret ${name} is reserved for startup or also set by opencode.server.env_commands; rename or remove one` });
    }
  }
  if (phase !== "up") {
    return;
  }
  yield* verifyNativeSettings(server);
  const fs = yield* FileSystem.FileSystem;
  if (file && (yield* fs.exists(yield* source(office.dir, file)))) {
    const tools = yield* toolsOf(office.dir, machineData);
    const identity = serverIdentity(yield* serverHome);
    if (tools.identity !== identity) {
      return yield* new PackageError({ message: `the managed OpenCode server uses ${identity}; encrypt ${file} to that identity's public key and unset any SOPS_AGE_KEY_FILE or XDG_CONFIG_HOME override selecting another identity` });
    }
    const values = yield* parsed(Schema.Record(Schema.String, Schema.String.check(Schema.isPattern(/^[^\0]*$/))), yield* decrypt(office.dir, file, tools), file);
    if (Object.keys(values).some(name => !allowed(name) || taken.includes(name))) {
      return yield* new PackageError({ message: `${file}: reserved variable or conflict with opencode.server.env_commands (contents withheld)` });
    }
  }
  if (yield* occupied(new URL(server.url))) {
    const name = serverUnitName(office.name);
    const unit = yield* unitState(name);
    if (unit.state !== "active") {
      return yield* new PackageError({ message: `cannot verify the listener at ${server.url} as this office's OpenCode service; stop its supervisor and listener before running office up` });
    }
    if (!unit.pid || !(yield* probe(server, unit.pid))) {
      return yield* new PackageError({ message: `${name} is running but not answering as this office's server; see journalctl --user -u ${name}; run office down, then office up` });
    }
  }
});

const env = (key: string, value: string) => "Environment=" + JSON.stringify(key + "=" + value).replaceAll("%", "%%");
const quote = (text: string) => "'" + text.replaceAll("'", String.raw`'\''`) + "'";

export const serverUnit = Effect.fn("opencode.serverUnit")(function* (server: Server) {
  const home = yield* serverHome.pipe(Effect.orDie);
  const binary = join(home, ".opencode/bin/opencode");
  const runProbe = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem>());

  return {
    id: "server",
    restartWhenChanged: ["scripts/serve.sh"],
    render: (facts, entries) => Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stat = yield* fs.stat(binary).pipe(Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.fail(new PackageError({ message: "OpenCode isn't installed at ~/.opencode/bin/opencode; run office up (or mise run opencode:install)" })),
      ));
      const digest = new Bun.CryptoHasher("sha256");
      digest.update([stat.dev, Option.getOrUndefined(stat.ino), stat.size, Option.getOrUndefined(stat.birthtime)?.getTime(), Option.getOrUndefined(stat.mtime)?.getTime()].join(":"));
      const config = serverConfigFile(facts.machineData);
      const file = environment(entries).file;
      const encrypted = file && (yield* source(facts.office.dir, file));
      for (const path of [config, encrypted]) {
        digest.update("\0");
        if (path && (yield* fs.exists(path))) {
          digest.update(new Bun.CryptoHasher("sha256").update(yield* fs.readFile(path)).digest("hex"));
        }
      }
      const url = new URL(server.url);
      const commands = Object.entries(server.env_commands ?? {}).map(([key, command]) => `set_from_command ${key} ${quote(command)}`).join("\n");
      return [
        "[Unit]", `Description=Managed OpenCode server for ${facts.office.name}`, "# LaunchInputs: " + digest.digest("hex"),
        "[Service]", "Type=exec", facts.launch("scripts/serve.sh"),
        env("OFFICE_SERVER_DIR", facts.office.dir), env("OFFICE_SERVER_HOST", server.listen_host ?? host(url.hostname)),
        env("OFFICE_SERVER_PORT", url.port || "80"), env("OFFICE_SERVER_CONFIG", config),
        env("SOPS_AGE_KEY_FILE", serverIdentity(home)),
        env("OFFICE_SERVER_STORE", encrypted ?? ""), env("OFFICE_SERVER_COMMANDS", commands),
        "UMask=0077", "KillMode=mixed", "TimeoutStopSec=10s", "Restart=on-failure", "RestartSec=2s",
        "SuccessExitStatus=143", "[Install]", "WantedBy=default.target", "",
      ].join("\n");
    }),
    ready: ({ pid }) => runProbe(probe(server, pid)),
  } satisfies UserUnitOptions;
});
