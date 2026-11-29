// The opt-in local OpenCode background service. OpenCode still owns service.json and its password.
import { createConnection } from "node:net";
import { isAbsolute, join, resolve } from "node:path";

import { Config, Console, Effect, FileSystem, Redacted, Schedule, Schema, Stream } from "effect";
import * as Digest from "effect/crypto/Digest";
import * as Base64 from "effect/encoding/Base64";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { hasSystemd } from "../systemd/systemd.ts";
import { profileEnvironment, systemBinDirs } from "../systemd/host-profile.ts";
import { machineFolders, type MachineFolders } from "../machine/paths.ts";
import { runCommand } from "../tools/process.ts";
import { claim } from "../machine/record.ts";
import { officeTool, requireOfficeTool } from "../tools/host-tools.ts";
import { type Office, OfficeError, readEnvFile } from "../../office.ts";
import { decode, openDecodeOptions, type Parsed } from "../../parse.ts";
import { looseStruct, Version } from "../../schema.ts";
import { requireHostIdentity, source, validateServerSecrets } from "../secrets/secrets.ts";
import { shellQuote } from "../tools/sfw.ts";
import { compareVersions } from "../../versions.ts";
import { say } from "../../report/index.ts";
import { plain } from "../../lib/plain.ts";
import { exists, officeFailure, typeAt } from "./files.ts";

const legacyUnit = "opencode-serve.service";
const revisionVariable = "OFFICE_SERVER_REVISION";

export function serverUnit(office: Office): string {
  return `office-${office.name}-opencode.service`;
}

export function serverUnitPath(folders: Pick<MachineFolders, "systemdUser">, office: Office): string {
  return resolve(folders.systemdUser, serverUnit(office));
}

function serverWantedFile(office: Office): string {
  return join(office.state, "managed-opencode.wanted");
}

export const markServerStopped = Effect.fn("opencode.markServerStopped")(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.remove(serverWantedFile(office), { force: true });
}, officeFailure);

/** `systemctl --user <args>`'s output; its failure in its own words. */
export const userSystemd = Effect.fn("opencode.userSystemd")(function* (args: string[]) {
  const ran = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* ChildProcess.make("systemctl", ["--user", ...args], { detached: false, stdin: "ignore" });
    const [stdout, stderr, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });

    return { ok: Number(status) === 0, stdout, stderr };
  })).pipe(Effect.catchTag("PlatformError", (error) => Effect.succeed({ ok: false, stdout: "", stderr: error.message })));

  if (!ran.ok) return yield* new OfficeError({ message: `systemctl --user ${args.join(" ")} failed: ${ran.stderr.trim() || "see systemd's user journal"}` });

  return ran.stdout.trim();
});

const activeUnit = Effect.fnUntraced(function* (name: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const status = yield* spawner.exitCode(ChildProcess.make("systemctl", ["--user", "is-active", "--quiet", name], { detached: false, stdin: "ignore", stdout: "ignore", stderr: "ignore" })).pipe(Effect.orElseSucceed(() => 1));

  return Number(status) === 0;
});

const property = (unit: string, name: string) => userSystemd(["show", `--property=${name}`, "--value", unit]);

function systemdQuote(text: string): string {
  return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("%", "%%")}"`;
}

// Effect has no PATH search; Bun's reads PATH from this process's environment unless given one.
const which = (name: string, options?: { PATH: string }) => Effect.sync(() => Bun.which(name, options));

const absoluteProgram = Effect.fnUntraced(function* (path: string) {
  const found = isAbsolute(path) ? path : yield* which(path);

  if (found === null) return yield* new OfficeError({ message: `could not resolve ${path} to an executable on PATH` });

  return resolve(found);
});

const opencodePath = Effect.fnUntraced(function* (office: Office, servicePath: string) {
  const folders = yield* machineFolders;
  const standard = yield* which("opencode", { PATH: `${folders.opencodeBin}:${servicePath}` });

  if (standard !== null) return yield* absoluteProgram(standard);
  const current = yield* plain(() => claim(office));
  const unitPath = serverUnitPath(folders, office);
  const recorded = current.kind === "ours" ? current.record.files.find(file => file.path === unitPath) : undefined;
  const program = recorded?.kind === "file" && recorded.service === "opencode" ? recorded.program : undefined;
  const path = (program === undefined ? null : yield* which(program)) ?? (yield* which("opencode"));

  if (path === null) return yield* new OfficeError({ message: "install OpenCode on this host first; office does not install it" });

  // Keep an installer-managed symlink, rather than resolving it to a versioned target.
  return yield* absoluteProgram(path);
});

const ServiceConfig = looseStruct({
  disabled: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(false))),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(49374))),
  hostname: Schema.String.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed("127.0.0.1"))),
  env: Schema.Record(Schema.String, Schema.String).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed({}))),
});

function readServiceFile<S extends Schema.ConstraintDecoder<unknown>>(path: string, schema: S) {
  const withheld: Parsed<S["Type"]> = { ok: false, errors: ["invalid OpenCode service JSON (contents withheld)"] };

  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = (yield* exists(path)) ? yield* fs.readFileString(path) : "{}";

    return yield* Effect.try({ try: () => decode(schema, JSON.parse(text), openDecodeOptions), catch: () => withheld });
  }).pipe(Effect.orElseSucceed(() => withheld));
}

function hostKey(host: string): string {
  if (host === "localhost") return "127.0.0.1";

  return host.replace(/^\[(::1)\]$/, "$1");
}

function serverAddress(office: Office): URL {
  const url = new URL(office.opencode.url);

  if (url.hostname === "localhost") url.hostname = "127.0.0.1";

  return url;
}

// Service discovery uses loopback, but OpenCode can save or register its actual bind address.
function matchesServiceHost(url: URL, host: string, listenHost?: "0.0.0.0"): boolean {
  return hostKey(host) === hostKey(url.hostname) || host === listenHost;
}

const checkAddress = Effect.fnUntraced(function* (url: URL, listenHost?: "0.0.0.0") {
  const path = join((yield* machineFolders).xdg.CONFIG, "opencode/service.json");
  const result = yield* readServiceFile(path, ServiceConfig);

  if (!result.ok) return yield* new OfficeError({ message: `${path}: invalid OpenCode service configuration (contents withheld)` });

  if (result.value.disabled) return yield* new OfficeError({ message: `${path}: OpenCode's background service is disabled; enable it before using managed mode` });

  const port = Number(url.port || 80);

  if (result.value.port !== port || !matchesServiceHost(url, result.value.hostname, listenHost)) {
    return yield* new OfficeError({ message: `OpenCode's service address in ${path} does not match ${url.origin}; correct the address before starting the office (changing service settings can stop the server)` });
  }

  if (Object.keys(result.value.env).length > 0) {
    return yield* new OfficeError({ message: `${path}: OpenCode's saved service environment takes precedence over the unit; remove it before using managed mode` });
  }
});

const optional = (name: string) => Config.String(name).pipe(Config.withDefault(undefined));

const serviceVariables = Config.all({ TMPDIR: optional("TMPDIR"), GH_CONFIG_DIR: optional("GH_CONFIG_DIR") });

export type ServerPlan = { unit: string; path: string; program: string; text: string; revision: string; hasSecrets: boolean };

/** Validate startup inputs without printing command output, decrypted data or runtime credentials. */
export const planServer = Effect.fn("opencode.planServer")(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;

  if (process.platform !== "linux" || !(yield* hasSystemd())) return yield* new OfficeError({ message: "opencode.managed requires Linux with a running systemd user manager" });

  if (office.opencode.managed === undefined) return yield* new OfficeError({ message: "office.yaml does not select a managed OpenCode server" });

  const url = serverAddress(office);
  const folders = yield* machineFolders;
  const servicePath = [folders.miseShims, join(folders.home, ".local/bin"), folders.opencodeBin, ...systemBinDirs].join(":");
  const program = yield* opencodePath(office, servicePath);
  const file = office.secrets?.server;
  const sops = file === undefined ? undefined : yield* absoluteProgram(yield* requireOfficeTool(office, "sops"));
  const identity = file === undefined ? undefined : yield* requireHostIdentity(office);
  const encrypted = file === undefined ? undefined : yield* source(office, file);
  const env = folders.envFile;

  const listenHost = office.opencode.managed.listenHost;

  yield* checkAddress(url, listenHost);

  if (file !== undefined && sops !== undefined && identity !== undefined) {
    if (!(yield* exists(identity))) return yield* new OfficeError({ message: "managed OpenCode server secrets require an authorized age identity file (SOPS_AGE_KEY_FILE or the standard SOPS age keys.txt)" });

    yield* validateServerSecrets(office, file, sops, identity);
  }

  const commands = Object.entries(office.opencode.managed.envCommands);
  const gh = commands.length === 0 ? undefined : (yield* officeTool(office, "gh"))?.path;
  const ghProgram = gh === undefined ? undefined : yield* absoluteProgram(gh);
  const launch = `exec ${shellQuote(program)} serve --service --hostname ${shellQuote(listenHost ?? hostKey(url.hostname))} --port ${url.port || "80"}`;

  const script = [
    "set -e",
    `cd ${shellQuote(office.dir)}`,
    `. ${shellQuote(env)}`,
    ...(ghProgram === undefined ? [] : [`gh() { ${shellQuote(ghProgram)} "$@"; }`]),
    ...commands.map(([key, command]) => [
      `if OFFICE_COMMAND_OUTPUT=$( ( eval ${shellQuote(command)} ) 2>/dev/null ); then`,
      '  OFFICE_COMMAND_OUTPUT=${OFFICE_COMMAND_OUTPUT#"${OFFICE_COMMAND_OUTPUT%%[![:space:]]*}"}',
      '  OFFICE_COMMAND_OUTPUT=${OFFICE_COMMAND_OUTPUT%"${OFFICE_COMMAND_OUTPUT##*[![:space:]]}"}',
      `  export ${key}="$OFFICE_COMMAND_OUTPUT"`,
      "else",
      `  unset ${key}`,
      `  printf '%s\\n' 'office: could not set ${key} from its command (output withheld)' >&2`,
      "fi",
      "unset OFFICE_COMMAND_OUTPUT",
    ].join("\n")),
    sops === undefined || encrypted === undefined
      ? launch
      : `exec ${shellQuote(sops)} exec-env --same-process ${shellQuote(encrypted)} ${shellQuote(launch)}`,
  ].join("\n");

  const variables = [...profileEnvironment(folders), `PATH=${servicePath}`];

  if (identity !== undefined) variables.push(`SOPS_AGE_KEY_FILE=${identity}`);

  const set = yield* serviceVariables.pipe(Effect.orDie);
  const ghConfig = join(folders.xdg.CONFIG, "gh");

  for (const [key, value, fallback] of [["TMPDIR", set.TMPDIR, "/tmp"], ["GH_CONFIG_DIR", set.GH_CONFIG_DIR, ghConfig]] as const) {
    variables.push(`${key}=${resolve(value || fallback)}`);
  }

  const unit = serverUnit(office);

  const text = [
    `# Generated by office for ${office.name}: managed OpenCode. Do not edit.`,
    "[Unit]",
    `Description=office ${office.name}: OpenCode background service`,
    "StartLimitIntervalSec=60",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=exec",
    // `down` also prevents an already-queued takeover or an enabled unit at login from starting.
    `ExecCondition=:/usr/bin/test -f ${systemdQuote(serverWantedFile(office))}`,
    ...variables.map((value) => `Environment=${systemdQuote(value)}`),
    // The colon prefix switches off systemd's $ expansion; only the inner shell expands variables.
    `ExecStart=:/bin/sh -c ${systemdQuote(script)}`,
    "UMask=0077",
    "KillMode=mixed",
    "TimeoutStopSec=10s",
    "Restart=always",
    "RestartSec=2s",
    "SuccessExitStatus=143",
    "RestartPreventExitStatus=0",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");

  const hashed: Uint8Array[] = [new TextEncoder().encode(text)];

  for (const input of [env, encrypted]) {
    if (input !== undefined && (yield* exists(input))) hashed.push(new TextEncoder().encode("\0"), yield* fs.readFile(input));
  }

  const revision = yield* Digest.Digest.use((digest) => digest.digestHex(Digest.sha256, concatenated(hashed))).pipe(Effect.provide(Digest.layerWebCrypto));

  return {
    unit, path: serverUnitPath(folders, office), program, revision, hasSecrets: file !== undefined,
    text: text.replace("\nExecStart=", `\nEnvironment=${revisionVariable}=${revision}\nExecStart=`),
  } satisfies ServerPlan;
}, officeFailure);

function concatenated(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const whole = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;

  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }

  return whole;
}

const Pid = Schema.Int.check(Schema.isGreaterThanOrEqualTo(2));
const ServerInfo = Schema.Struct({ pid: Pid, version: Version });
const Registration = Schema.Struct({ pid: Pid, url: Schema.String });

type ServerInfo = typeof ServerInfo.Type;

const serverInfo = Effect.fnUntraced(function* (office: Office) {
  const { OPENCODE_PASSWORD: saved } = yield* plain(() => readEnvFile(join(office.state, "secrets.env")));

  if (saved === undefined) return undefined;

  const password = Redacted.make(saved);
  const authorization = Redacted.make(`Basic ${Base64.encode(`opencode:${Redacted.value(password)}`)}`);
  const client = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.get(new URL("/api/info", serverAddress(office)), { headers: { authorization: Redacted.value(authorization) } });

  return yield* client.execute(request).pipe(
    Effect.flatMap((response) => response.status >= 200 && response.status < 300 ? response.json : Effect.succeed(undefined)),
    Effect.map((body): ServerInfo | undefined => {
      if (body === undefined) return undefined;

      const info = decode(ServerInfo, body, openDecodeOptions);

      return info.ok ? info.value : undefined;
    }),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.timeout(1500),
    Effect.orElseSucceed(() => undefined),
  );
});

const serverPid = (office: Office) => Effect.map(serverInfo(office), (info) => info?.pid);

const mainPid = (unit: string) => Effect.map(property(unit, "MainPID"), (pid) => Number(pid) || 0);

const registeredHere = Effect.fnUntraced(function* (office: Office, pid: number) {
  const file = join((yield* machineFolders).xdg.STATE, "opencode/service.json");
  const result = yield* readServiceFile(file, Registration);

  if (!result.ok || result.value.pid !== pid) return false;

  const expected = serverAddress(office);
  const registered = yield* Effect.try({ try: () => new URL(result.value.url), catch: () => undefined }).pipe(Effect.orElseSucceed(() => undefined));

  return registered !== undefined && expected.protocol === registered.protocol && expected.port === registered.port && matchesServiceHost(expected, registered.hostname, office.opencode.managed?.listenHost);
}, Effect.catchDefect(() => Effect.succeed(false)));

const runningRevision = Effect.fnUntraced(function* (pid: number) {
  const fs = yield* FileSystem.FileSystem;
  const prefix = `${revisionVariable}=`;
  const environ = yield* fs.readFileString(`/proc/${pid}/environ`).pipe(Effect.orElseSucceed(() => undefined));

  return environ?.split("\0").find((entry) => entry.startsWith(prefix))?.slice(prefix.length);
});

/** Whether something listens at the office's OpenCode address, or keeps the probe waiting. Effect's sockets don't tell a refusal from other failures. */
function occupied(office: Office) {
  const url = serverAddress(office);

  return Effect.callback<boolean>((resume) => {
    const socket = createConnection({ host: hostKey(url.hostname), port: Number(url.port || 80), timeout: 1500 });

    socket.on("connect", () => { socket.destroy(); resume(Effect.succeed(true)); });
    socket.on("timeout", () => { socket.destroy(); resume(Effect.succeed(true)); });
    socket.on("error", (error: NodeJS.ErrnoException) => resume(Effect.succeed(error.code !== "ECONNREFUSED")));

    return Effect.sync(() => socket.destroy());
  });
}

/** The old Mindframe-Z unit uses the manager's HOME/XDG roots. Do not consider it in a scratch profile. */
const legacyActive = Effect.fnUntraced(function* () {
  const values = yield* readManagerEnvironment();
  const folders = yield* machineFolders;
  const ownHome = folders.home;
  const managerHome = values.HOME ?? ownHome;

  return ownHome === managerHome &&
    folders.xdg.STATE === (values.XDG_STATE_HOME || join(managerHome, ".local/state")) &&
    folders.xdg.CONFIG === (values.XDG_CONFIG_HOME || join(managerHome, ".config")) &&
    (yield* activeUnit(legacyUnit));
});

const readManagerEnvironment = Effect.fnUntraced(function* () {
  const entries = (yield* userSystemd(["show-environment"])).split("\n");
  const value = (key: string) => entries.find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1);

  return { HOME: value("HOME"), XDG_STATE_HOME: value("XDG_STATE_HOME"), XDG_CONFIG_HOME: value("XDG_CONFIG_HOME") };
});

type Incumbent = { stray: number | undefined; legacy: boolean };

/** Refuse a plain up before it mutates services. Only replace the authenticated local registration. */
export const serverIncumbent = Effect.fn("opencode.serverIncumbent")(function* (office: Office, upgrade: boolean) {
  const unit = serverUnit(office);
  const fragment = yield* property(unit, "FragmentPath");

  if ((fragment !== "" && fragment !== serverUnitPath(yield* machineFolders, office)) || (yield* property(unit, "DropInPaths")) !== "") {
    return yield* new OfficeError({ message: `${unit} has a different unit file or a drop-in; remove the override before running office up` });
  }

  const own = yield* mainPid(unit);
  const pid = yield* serverPid(office);
  const legacy = yield* legacyActive();
  const stray = pid === own ? undefined : pid;

  if ((stray !== undefined || legacy) && !upgrade) {
    return yield* new OfficeError({ message: `${legacy ? `${legacyUnit} is active` : `OpenCode PID ${stray} is running outside the office's unit`}; office up --upgrade explicitly takes over. ${legacy ? `Disable ${legacyUnit} and any restart timer for it yourself; office never disables them.` : "Stop any other supervisor first."}` });
  }

  if (stray !== undefined && !(yield* registeredHere(office, stray))) return yield* new OfficeError({ message: "the OpenCode listener is not this profile's registered service; stop it yourself before office can start" });

  if (pid === undefined && own === 0 && (yield* occupied(office))) return yield* new OfficeError({ message: `cannot identify the listener at ${office.opencode.url}; check OPENCODE_PASSWORD in state/secrets.env or stop the listener yourself` });

  return { stray, legacy } satisfies Incumbent;
}, officeFailure);

/** A process's start time, /proc/PID/stat field 22; the parenthesized comm field can itself contain spaces. */
const processIdentity = Effect.fnUntraced(function* (pid: number) {
  const stat = yield* FileSystem.FileSystem.use(fs => fs.readFileString(`/proc/${pid}/stat`));

  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
});

const queueRestart = Effect.fnUntraced(function* (office: Office, plan: ServerPlan, { stray, legacy }: Incumbent) {
  const lines = ["set -eu", `test -f ${shellQuote(serverWantedFile(office))} || exit 0`];

  if (legacy) lines.push(`systemctl --user stop ${legacyUnit}`);

  if (stray !== undefined) {
    const identity = yield* processIdentity(stray).pipe(Effect.mapError(() => new OfficeError({ message: "the registered OpenCode process changed during takeover; run office up --upgrade again" })));

    if (identity === undefined || !/^\d+$/.test(identity)) return yield* new OfficeError({ message: "could not identify the registered OpenCode process" });

    lines.push(
      `same_process() { [ "$(sed -n 's/^.*) \\([^ZX]\\)/\\1/p' /proc/${stray}/stat 2>/dev/null | cut -d ' ' -f20)" = ${identity} ]; }`,
      `if same_process; then kill -TERM ${stray}; fi`,
      "for wait in 1 2 3 4 5 6 7 8 9 10; do if ! same_process; then break; fi; sleep 1; done",
      `if same_process; then printf '%s\\n' 'office: previous OpenCode process did not exit; stop it and retry' >&2; exit 1; fi`,
    );
  }

  lines.push(`exec systemctl --user restart ${plan.unit}`);

  const job = plan.unit.replace(/\.service$/, "-restart.service");
  const result = yield* runCommand(["systemd-run", "--user", "--collect", "--no-block", "--quiet", "--unit", job, "/bin/sh", "-c", lines.join("\n")]);

  if (result.status !== 0) return yield* new OfficeError({ message: `could not queue the OpenCode restart; check the systemd user manager (${job})` });
});

/** The schedule a readiness wait polls on: every half second, up to `attempts` tries in all. */
function polls<A>(attempts: number, again: (outcome: A) => boolean) {
  return { schedule: Schedule.spaced("500 millis"), while: again, times: attempts - 1 };
}

/**
 * Starts, keeps or restarts the managed server after `written` brought its unit file to the plan
 * (`writeServerUnit`, which already reloaded a written file). A stopped unit starts; a running one
 * restarts only on `upgrade`, and only for a takeover or when it runs another revision than the
 * plan, in a job independent of this terminal: it is pending until an outside check verifies it.
 */
export const startServer = Effect.fn("opencode.startServer")(function* (office: Office, plan: ServerPlan, upgrade: boolean, written: "unchanged" | "written" | "held") {
  const fs = yield* FileSystem.FileSystem;
  const incumbent = yield* serverIncumbent(office, upgrade);
  const { unit, path, program } = plan;
  const active = yield* activeUnit(unit);

  if ((yield* property(unit, "NeedDaemonReload")) === "yes") yield* userSystemd(["daemon-reload"]);

  if ((yield* property(unit, "FragmentPath")) !== path || (yield* property(unit, "DropInPaths")) !== "") {
    return yield* new OfficeError({ message: `${unit} has a different unit file or a drop-in; remove the override before running office up` });
  }

  if ((yield* property(unit, "UnitFileState")) !== "enabled") yield* userSystemd(["enable", path]);

  yield* fs.makeDirectory(office.state, { recursive: true });
  const marker = serverWantedFile(office);
  const existing = yield* typeAt(marker);

  if (existing === undefined) yield* fs.writeFileString(marker, "", { flag: "wx", mode: 0o600 });
  else if (existing !== "File") return yield* new OfficeError({ message: `${marker} is not an office state file` });

  yield* plain(() => say(`${unit} runs ${program}`, "office: "));

  const own = active ? yield* mainPid(unit) : 0;
  const stale = written === "written" || (own !== 0 && (yield* runningRevision(own)) !== plan.revision);

  if (upgrade && (incumbent.legacy || incumbent.stray !== undefined || (active && stale))) {
    if (incumbent.legacy) yield* plain(() => say(`taking over ${legacyUnit}; disable it and any restart timer for it yourself`, "office: "));

    yield* plain(() => say(`queueing OpenCode restart independently of this terminal; verify with office check or journalctl --user -u ${unit.replace(/\.service$/, "-restart.service")} -u ${unit}`, "office: "));
    yield* queueRestart(office, plan, incumbent);

    return;
  }

  if (!active) yield* userSystemd(["start", unit]);

  const attempt = Effect.gen(function* () {
    const pid = yield* serverPid(office);

    if (pid === undefined) return "waiting" as const;

    if (pid !== (yield* mainPid(unit))) return "other" as const;

    if ((yield* runningRevision(pid)) !== plan.revision) {
      yield* plain(() => say(`pending: ${unit} runs PID ${pid} under its previous settings${written === "held" ? " and unit definition" : ""}; office setup offers the restart (office up --upgrade also applies it)`, "office: "));
    } else if (written === "held") {
      // The process runs the current revision, but the installed file is another one, which the next start would run.
      yield* plain(() => say(`pending: ${unit} runs PID ${pid} with the current settings, but its installed unit definition differs; office up --upgrade installs it`, "office: "));
    } else {
      yield* plain(() => say(`${unit}: verified OpenCode at systemd PID ${pid} with the current settings`, "office: "));
    }

    return "answered" as const;
  });

  if ((yield* attempt.pipe(Effect.repeat(polls(30, (outcome) => outcome === "waiting")))) === "answered") return;

  return yield* new OfficeError({ message: `${unit} did not become the healthy OpenCode server at ${office.opencode.url}; see journalctl --user -u ${unit} and check the service password` });
}, officeFailure);

/** The office's own managed server, serving under an older plan (environment file, unit or secrets) than the current one. */
export type StaleServer = { unit: string; pid: number; inside: boolean };

/**
 * The office's managed server when its unit's own main process answers as the office's server
 * but started under another revision; undefined when it is current, stopped, not answering, not
 * the unit's process, or the unit file isn't the office's.
 */
export const staleServer = Effect.fn("opencode.staleServer")(function* (office: Office, plan: ServerPlan) {
  const { unit } = plan;

  if (!(yield* activeUnit(unit)) || (yield* property(unit, "FragmentPath")) !== plan.path || (yield* property(unit, "DropInPaths")) !== "") return undefined;

  const own = yield* mainPid(unit);

  if (own === 0 || (yield* serverPid(office)) !== own || (yield* runningRevision(own)) === plan.revision) return undefined;

  return { unit, pid: own, inside: yield* inManagedServer(office) } satisfies StaleServer;
}, officeFailure);

/**
 * Restarts the office's unit alone, from a terminal outside it, and waits until a new main
 * process answers with the current revision. Takes over nothing and changes no pin.
 */
export const restartStaleServer = Effect.fn("opencode.restartStaleServer")(function* (office: Office, plan: ServerPlan, stale: StaleServer) {
  if (stale.inside) return yield* new OfficeError({ message: "this terminal runs inside the managed OpenCode server; queue the restart instead" });

  const identity = yield* processIdentity(stale.pid);

  if ((yield* mainPid(plan.unit)) !== stale.pid || !(yield* processIdentityIs(stale.pid, identity))) return yield* new OfficeError({ message: "the managed OpenCode PID changed before restart; leaving it alone" });

  yield* userSystemd(["restart", plan.unit]);

  const attempt = Effect.gen(function* () {
    const pid = yield* serverPid(office);

    if (pid === undefined || pid === stale.pid || pid !== (yield* mainPid(plan.unit))) return undefined;

    if ((yield* runningRevision(pid)) === plan.revision) return pid;

    return yield* new OfficeError({ message: `${plan.unit} restarted as PID ${pid}, but not with the current settings; see journalctl --user -u ${plan.unit}` });
  });

  const pid = yield* attempt.pipe(Effect.repeat(polls(60, (answered) => answered === undefined)));

  if (pid !== undefined) return pid;

  return yield* new OfficeError({ message: `${plan.unit} did not answer as the office's OpenCode after the restart; see journalctl --user -u ${plan.unit}` });
}, officeFailure);

/** Queues the office unit's restart in a job of its own, for a terminal the restart would close. */
export const queueStaleRestart = Effect.fn("opencode.queueStaleRestart")(function* (office: Office, plan: ServerPlan) {
  yield* queueRestart(office, plan, { stray: undefined, legacy: false });
}, officeFailure);

/** Don't run a synchronous restart from a terminal that would die with the server. */
export const inManagedServer = Effect.fn("opencode.inManagedServer")(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;

  return process.platform === "linux" && (yield* fs.readFileString("/proc/self/cgroup")).split(/[\/\n]/).includes(serverUnit(office));
}, officeFailure);

const updateUnitProperties = "FragmentPath,DropInPaths,NeedDaemonReload,UnitFileState,ActiveState,SubState,MainPID,ExecMainPID,ExecMainCode,ExecMainStatus";

const updateUnit = Effect.fnUntraced(function* (office: Office) {
  const unit = serverUnit(office);
  const result = (yield* userSystemd(["show", `--property=${updateUnitProperties}`, unit])).split("\n");
  const read = (key: string) => result.find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1);

  if (read("FragmentPath") !== serverUnitPath(yield* machineFolders, office) || read("DropInPaths") !== "" || read("NeedDaemonReload") !== "no") {
    return yield* new OfficeError({ message: `${unit} has a different loaded file, a drop-in, or a pending reload; run office up before updating` });
  }

  const active = read("ActiveState") === "active";
  const recovering = read("ActiveState") === "activating" && read("SubState") === "auto-restart";
  // `serve --service` exits cleanly when an incumbent wins. A stopped/never-run unit does not
  // have a successful main process exit (OpenCode exits 143 when systemd stops it).
  const displaced = read("ActiveState") === "inactive" && read("ExecMainCode") === "1" && read("ExecMainStatus") === "0" && Number(read("ExecMainPID")) >= 2;

  const enabled = read("UnitFileState") === "enabled";

  return { eligible: enabled && (active || recovering || displaced), stopped: !enabled || (read("ActiveState") === "inactive" && read("ExecMainStatus") === "143"), active, displaced, main: Number(read("MainPID")) || 0 };
});

export type UpdatePeer = ServerInfo & { owned: boolean };

/** Accept only a healthy, authenticated service registered to this profile and origin. */
export const updatePeer = Effect.fn("opencode.updatePeer")(function* (office: Office) {
  if (!(yield* exists(serverWantedFile(office)))) return undefined;

  const state = yield* updateUnit(office);

  if (!state.eligible) return undefined;

  const info = yield* serverInfo(office);

  if (!info || !(yield* registeredHere(office, info.pid))) {
    if (!state.active && !(yield* occupied(office))) return undefined;

    return yield* new OfficeError({ message: "cannot verify the registered OpenCode listener; leaving it alone" });
  }

  const owned = info.pid === state.main;

  if (!owned && (yield* activeUnit(legacyUnit))) return yield* new OfficeError({ message: "the legacy OpenCode unit is active; take over the listener explicitly first" });

  return { ...info, owned } satisfies UpdatePeer;
}, officeFailure);

const takeOverAgentPeer = Effect.fnUntraced(function* (office: Office, program: string, peer: UpdatePeer) {
  const fs = yield* FileSystem.FileSystem;
  const identity = yield* processIdentity(peer.pid);
  const confirmed = yield* updatePeer(office);

  if (confirmed === undefined) return false;

  if (confirmed.owned || confirmed.pid !== peer.pid || !/^\d+$/.test(identity)) {
    return yield* new OfficeError({ message: "the registered OpenCode process changed during takeover; retry from a separate terminal" });
  }

  // A different .service owns a supervised listener. Only a client-spawned native OpenCode
  // of this profile can be taken over here; other supervisors need explicit intervention.
  const group = (yield* fs.readFileString(`/proc/${peer.pid}/cgroup`)).trim();
  const binary = (yield* fs.readLink(`/proc/${peer.pid}/exe`)).replace(/ \(deleted\)$/, "");

  if (group.split("\n").some((line) => line.endsWith(".service")) || binary !== (yield* fs.realPath(program))) {
    return yield* new OfficeError({ message: "the registered server is not an unsupervised copy of this OpenCode install; leaving it alone" });
  }

  if (!(yield* exists(serverWantedFile(office))) || !(yield* updateUnit(office)).eligible) return false;

  if (!(yield* processIdentityIs(peer.pid, identity))) return yield* new OfficeError({ message: "the registered OpenCode PID changed before takeover" });

  // Effect signals only the processes it spawned; this one is OpenCode's own.
  yield* Effect.try({ try: () => process.kill(peer.pid, "SIGTERM"), catch: (error) => new OfficeError({ message: error instanceof Error ? error.message : String(error) }) });

  // A connected TUI also tries to fill this gap. Wait for the exact process, not a long delay.
  const remains = yield* processIdentityIs(peer.pid, identity).pipe(
    Effect.repeat({ schedule: Schedule.max([Schedule.spaced("20 millis"), Schedule.during("10 seconds")]), while: (same) => same }),
  );

  if (remains) return yield* new OfficeError({ message: "the previous OpenCode listener did not exit; leaving the managed unit alone" });

  if (!(yield* exists(serverWantedFile(office))) || !(yield* updateUnit(office)).eligible) return false;

  const unit = serverUnit(office);

  if ((yield* occupied(office)) && (yield* serverPid(office)) !== (yield* mainPid(unit))) return yield* new OfficeError({ message: "another process took the OpenCode address; leaving it alone" });

  yield* userSystemd(["start", unit]);

  return true;
});

/** Reconcile the already-installed, recorded unit. Never writes its files or restarts other services. */
export const applyAgentServerVersion = Effect.fn("opencode.applyAgentServerVersion")(function* (office: Office, program: string, version: string, peer: UpdatePeer) {
  const unit = serverUnit(office);
  let takenOver = !peer.owned;

  if (peer.owned) {
    const state = yield* updateUnit(office);

    if (!(yield* exists(serverWantedFile(office))) || state.stopped) return;

    if (!state.active || state.main !== peer.pid) return yield* new OfficeError({ message: "the managed OpenCode PID changed before restart; leaving it alone" });

    // Unlike restart, try-restart does not bring back an explicitly stopped unit.
    yield* userSystemd(["try-restart", unit]);
  } else if (!(yield* takeOverAgentPeer(office, program, peer))) {
    return;
  }

  let strayPid = 0;
  let currentPid = 0;

  const attempt = Effect.gen(function* () {
    if (!(yield* exists(serverWantedFile(office)))) return "done" as const;

    const state = yield* updateUnit(office);

    if (state.stopped) return "done" as const;

    const info = yield* serverInfo(office);
    const previousPid = currentPid;

    currentPid = 0;

    if (info !== undefined && info.pid !== peer.pid && (yield* registeredHere(office, info.pid))) {
      if (state.active && info.pid === state.main && info.version === version) {
        currentPid = info.pid;

        if (currentPid === previousPid) {
          yield* Console.log(`office: managed OpenCode ${version} verified at systemd PID ${info.pid}`);

          return "done" as const;
        }
      }

      if (state.eligible && info.pid !== state.main && (state.displaced || strayPid === info.pid)) {
        if (takenOver) return yield* new OfficeError({ message: "another OpenCode client took the address again; leaving it alone" });

        if (compareVersions(version, info.version) < 0) return yield* new OfficeError({ message: "the new listener is newer than the installed OpenCode; leaving it alone" });

        yield* Console.log("office: a client registered during restart; taking over the verified same-profile server once");

        if (!(yield* takeOverAgentPeer(office, program, { ...info, owned: false }))) return "done" as const;

        takenOver = true;
      }

      strayPid = info.pid;
    }

    return "waiting" as const;
  });

  if ((yield* attempt.pipe(Effect.repeat(polls(30, (outcome) => outcome === "waiting")))) === "done") return;

  return yield* new OfficeError({ message: `${unit} did not register a healthy OpenCode ${version} at its systemd PID; check the unit journal` });
}, officeFailure);

const processIdentityIs = Effect.fnUntraced(function* (pid: number, identity: string) {
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.readFileString(`/proc/${pid}/stat`).pipe(Effect.orElseSucceed(() => undefined));

  if (stat === undefined) return false;

  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");

  return fields[0] !== "Z" && fields[0] !== "X" && fields[19] === identity;
});

/** What `office check` says of the managed server; `matches` is how the recorded unit compares with the plan (`matchesServerUnit`). */
export const serverReport = Effect.fn("opencode.serverReport")(function* (office: Office, plan: ServerPlan, matches: "current" | "pending" | "different") {
  const { unit, program } = plan;
  const loaded = (yield* property(unit, "FragmentPath")) === plan.path && (yield* property(unit, "DropInPaths")) === "";
  const matching = matches !== "different" && loaded;
  const enabled = (yield* property(unit, "UnitFileState")) === "enabled";
  const active = yield* activeUnit(unit);
  const own = yield* mainPid(unit);
  const pid = yield* serverPid(office);
  const outside = pid !== undefined && pid !== own;
  const pending = matches === "pending" || (own !== 0 && (yield* runningRevision(own)) !== plan.revision);

  const detail = [
    unit, !matching ? "unit missing or different" : matches === "pending" ? "unit definition pending" : "unit matches", enabled ? "enabled" : "not enabled",
    active ? "active" : "not active", program,
    outside ? "the server is running outside the office's unit; run office up --upgrade" : pid === undefined ? "server not responding (check the unit journal and service password)" : `server and unit PID ${pid}`,
    ...(pending ? ["restart pending: office setup offers it (or office up --upgrade)"] : []),
    plan.hasSecrets ? "secrets file decrypts" : "no server secrets configured",
  ].join("; ");

  const ok: boolean | "warn" = matching && enabled && active && pid !== undefined && !outside ? pending ? "warn" : true : false;

  return { ok, detail };
}, officeFailure);
