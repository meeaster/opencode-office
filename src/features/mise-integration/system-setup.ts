// What `office setup` does about the machine beyond the office's folder, in an office that
// manages its machine: the system setup the office's own files declare, and the managed OpenCode
// server running with older settings.
//
// System setup. The packages' system recipes (src/features/mise-integration/system.ts) and the office's machine.toml
// declare mise `[bootstrap]` packages and files, such as Chrome from apt or the headers a tool
// builds against. Setup asks mise what they would change, with mise reading only the office's own
// files: a scratch MISE_CONFIG_DIR whose conf.d links the office's fragments and machine.toml, an
// empty system config folder, from `/`. So bootstrap resources of the user's own mise config, of
// another tool or of a project are never planned or applied here. Each applying block's prepare
// script answers `--check` without sudo or network. With nothing to do it asks nothing. Otherwise
// it lists what is pending and, only when the user answers yes in a terminal, runs
// `mise bootstrap --only packages,files` in the same scope, where mise and the prepare scripts ask
// for sudo themselves; then it checks again, and fails setup unless nothing is left. Without a
// terminal it applies nothing, whatever consent the machine record holds. Setup runs this before
// `office up` installs tools, so tools that build against system headers find them.
//
// Verification. Once the tools are installed, each applying block's verify script runs in a fresh
// shell holding only the office's environment file, so it proves what agents and terminals get.
//
// The server. After `office up`, a managed server whose running process predates the current
// settings (its environment file, unit or secrets) is offered a restart of the office's unit alone:
// never `office up --upgrade`, never another process, never a pin. Declining keeps it serving as it
// was. A terminal inside the server can't restart it synchronously, so the restart is queued as
// setup's last act.
import { basename, join } from "node:path";

import { Config, Effect, FileSystem, Option, type PlatformError, Schema, Stream } from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import type { StaleServer } from "../opencode/host-server.ts";
import { envFilePath, home } from "../machine/paths.ts";
import { claim } from "../machine/record.ts";
import { type Office, OfficeError } from "../../office.ts";
import { systemApplies } from "./system.ts";
import { destinationProblems } from "./projection.ts";
import { machineFiles } from "./delivery.ts";
import type { GatheredPackage } from "../../gather.ts";
import { plain, plainPromise } from "../../lib/plain.ts";
import { decode, openDecodeOptions } from "../../parse.ts";
import { inherit, progress, say, warn } from "../../report/index.ts";

/** A command's outcome: its exit status and what it printed, when it didn't print to the terminal. */
export type RunResult = { status: number; stdout: string; stderr: string };

/**
 * Runs a command; `env` adds to this process's environment, and a variable set to undefined is
 * left out; `terminal` gives it this terminal, for sudo's password prompt.
 */
export type Run = (command: string[], options: { env?: Record<string, string | undefined>; cwd?: string; terminal?: boolean }) => Effect.Effect<RunResult, never, ChildProcessSpawner.ChildProcessSpawner>;

// Not detached, so a Ctrl+C in the terminal reaches it, and mise's sudo prompt gets the terminal.
const runCommand: Run = (command, { env, cwd, terminal = false }) => Effect.scoped(Effect.gen(function* () {
  const options = { env, extendEnv: true, cwd, detached: false } as const;

  if (terminal) {
    const child = yield* ChildProcess.make(command[0], command.slice(1), { ...options, stdin: "inherit", stdout: "inherit", stderr: "inherit" });

    return { status: Number(yield* child.exitCode), stdout: "", stderr: "" } satisfies RunResult;
  }

  const child = yield* ChildProcess.make(command[0], command.slice(1), { ...options, stdin: "ignore" });
  const [stdout, stderr, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });

  return { status: Number(status), stdout, stderr } satisfies RunResult;
})).pipe(Effect.catchTag("PlatformError", (error) => Effect.succeed({ status: 1, stdout: "", stderr: error.message } satisfies RunResult)));

export type Ask = (text: string) => Promise<string>;

/** What a prepare script's --check exits with when a run would change something. */
const prepareWouldChange = 100;

/** Variables that would point mise at other config than the scope's. */
const foreignConfig = ["MISE_GLOBAL_CONFIG_FILE", "MISE_CONFIG_FILE", "MISE_ENV", "MISE_OVERRIDE_CONFIG_FILENAMES", "MISE_OVERRIDE_TOOL_VERSIONS_FILENAMES"];

const platformFailure = (error: PlatformError.PlatformError) => Effect.fail(new OfficeError(error.message));

const exists = (path: string) => FileSystem.FileSystem.pipe(Effect.flatMap(fs => fs.exists(path)), Effect.orElseSucceed(() => false));

/** Whether a mise file declares any `[bootstrap…]` table. */
const declaresBootstrap = (path: string) => FileSystem.FileSystem.pipe(
  Effect.flatMap(fs => fs.readFileString(path)),
  Effect.map(text => /^\s*\[\s*bootstrap[.\]\s]/m.test(text)),
);

/**
 * Runs `body` with an environment in which mise reads only the office's machine-wide files, in
 * the order mise's global conf.d holds their links. The scratch folder goes when it returns.
 */
const inScope = <A>(office: Office, body: (env: Record<string, string | undefined>) => Effect.Effect<A, never, ChildProcessSpawner.ChildProcessSpawner>) => Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "office-system-" });
  const conf = join(dir, "conf.d");

  yield* fs.makeDirectory(conf);
  yield* fs.makeDirectory(join(dir, "system"));

  for (const [index, file] of (yield* machineFiles(office)).entries()) yield* fs.symlink(file, join(conf, `${String(index).padStart(2, "0")}-${basename(file)}`));

  return yield* body({ MISE_CONFIG_DIR: dir, MISE_SYSTEM_CONFIG_DIR: join(dir, "system"), ...Object.fromEntries(foreignConfig.map(name => [name, undefined])) });
}));

const Plan = Schema.Struct({
  resources: Schema.Array(Schema.Struct({ id: Schema.Struct({ kind: Schema.String, name: Schema.String }), action: Schema.String, current: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
  summary: Schema.Struct({ unchanged: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))) }),
});

/** Where the office's system setup stands on this machine. */
type SystemStatus =
  | { kind: "skipped"; reason: string }
  | { kind: "ready"; unchanged: number }
  | { kind: "pending"; pending: string[] }
  | { kind: "failed"; problems: string[] };

/** The packages whose system recipe applies here. */
const applying = Effect.fnUntraced(function* (office: Office, installed: GatheredPackage[]) {
  const found: GatheredPackage[] = [];

  for (const item of installed) if (yield* systemApplies(office, item)) found.push(item);

  return found;
});

/** Why setup leaves the machine's system setup alone, or undefined when it is this office's to offer. */
const notOurs = Effect.fnUntraced(function* (office: Office) {
  if (process.platform !== "linux") return "only Linux machines have it";

  if ((yield* plain(() => claim(office))).kind !== "ours") return "this office doesn't manage this machine";

  for (const file of yield* machineFiles(office)) if (yield* declaresBootstrap(file)) return undefined;

  return "the office declares none";
});

/** What the office's system setup would change here, asked without sudo, network or changes. */
const systemStatus = (office: Office, installed: GatheredPackage[], mise: string, run: Run): Effect.Effect<SystemStatus, OfficeError | PlatformError.PlatformError, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner> => Effect.gen(function* () {
  const reason = yield* notOurs(office);

  if (reason !== undefined) return { kind: "skipped", reason };

  const pending: string[] = [];
  const problems = yield* destinationProblems(office, installed);

  if (problems.length) return { kind: "failed", problems };
  const missing: string[] = [];

  for (const item of yield* applying(office, installed)) {
    const system = item.system;

    if (system?.prepare !== undefined) {
      const result = yield* run(["bash", join(item.dir, system.prepare), "--check"], {});

      if (result.status === prepareWouldChange) pending.push(...result.stdout.split("\n").filter((line) => line.trim() !== "").map((line) => `package ${item.entry.name}: ${line.trim()}`));
      else if (result.status !== 0) problems.push(`package ${item.entry.name}'s ${system.prepare} --check failed: ${(result.stderr || result.stdout).trim()}`);
    }

    for (const path of system?.ready ?? []) if (!(yield* exists(path))) missing.push(`package ${item.entry.name}: ${path} is missing, though mise has nothing left to install`);
  }

  const planned = yield* inScope(office, (env) => run([mise, "bootstrap", "plan", "--json"], { env, cwd: "/" }));
  let unchanged = 0;

  if (planned.status !== 0) problems.push(`mise bootstrap plan failed: ${planned.stderr.trim()}`);
  else {
    let document: unknown;

    try {
      document = JSON.parse(planned.stdout);
    } catch {
      document = undefined;
    }

    const plan = decode(Plan, document, openDecodeOptions);

    if (!plan.ok) problems.push(`mise bootstrap plan printed no plan office reads: ${plan.errors.join("; ")}`);
    else {
      unchanged = plan.value.summary.unchanged;

      for (const resource of plan.value.resources) {
        // A hook runs on every apply, so mise lists it as `run`, which isn't a change.
        if (resource.action !== "noop" && resource.action !== "run") pending.push(`${resource.id.kind} ${resource.id.name}: ${resource.action}${resource.current ? ` (now ${resource.current})` : ""}`);
      }
    }
  }

  if (problems.length > 0) return { kind: "failed", problems };

  // A ready path mise and the prepare scripts don't account for shows the declarations drifted.
  if (pending.length === 0 && missing.length > 0) return { kind: "pending", pending: missing };

  return pending.length > 0 ? { kind: "pending", pending } : { kind: "ready", unchanged };
});

/** What the system step did: nothing to do, applied, left for later, or not this office's to do. */
export type SystemOutcome = "ready" | "applied" | "deferred" | "skipped";

/** A warning that the system setup waits, under its old name when no reporter runs. */
const deferred = (text: string) => warn(text, `System setup: ${text}`);

const list = (lines: string[]) => lines.map((line) => `  - ${line}`).join("\n");

/**
 * Setup's system step: says where the office's system setup stands and, when something is
 * pending and the user agrees in a terminal, applies it through mise in the office's scope, then
 * checks that nothing is left. Throws when a check fails or the apply leaves something undone.
 */
export const systemStep = Effect.fn("mise.systemStep")(function* (office: Office, installed: GatheredPackage[], { mise, ask, run = runCommand }: { mise: string; ask: Ask | undefined; run?: Run }) {
  yield* plain(() => progress("asking mise what would change (no sudo, no network)"));

  const status = yield* systemStatus(office, installed, mise, run);

  if (status.kind === "skipped") {
    yield* plain(() => say(`none here (${status.reason})`, "System setup: "));

    return "skipped" satisfies SystemOutcome;
  }

  if (status.kind === "failed") return yield* new OfficeError(`System setup: couldn't tell what is pending:\n${list(status.problems)}`);

  if (status.kind === "ready") {
    yield* plain(() => say(`nothing to do; the ${status.unchanged} packages and files this office declares are in place`, "System setup: "));

    return "ready" satisfies SystemOutcome;
  }

  yield* plain(() => say(`the office's packages and machine.toml declare system packages and files this machine lacks:\n${list(status.pending)}`, "System setup: "));

  if (ask === undefined) {
    yield* plain(() => deferred("not applied without a terminal, as it needs sudo; rerun office setup in a terminal to apply it. Tools that build against these packages can fail to install until then"));

    return "deferred" satisfies SystemOutcome;
  }

  const answer = yield* plainPromise(() => ask("Apply it now? mise installs them from this terminal, reading only this office's files, and asks for your sudo password itself. [yes/no]"));

  if (answer !== "yes") {
    yield* plain(() => deferred("left as it is; rerun office setup to apply it. Tools that build against these packages can fail to install until then"));

    return "deferred" satisfies SystemOutcome;
  }

  // mise and the prepare scripts ask for sudo's password on this terminal, and mise refuses sudo
  // when its output isn't one; so mise gets the terminal itself, with the live display paused.
  const runApply = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>());

  const applied = yield* plainPromise(() => inherit("mise bootstrap --only packages,files: mise asks for your sudo password itself; its output follows", () =>
    runApply(inScope(office, (env) => run([mise, "bootstrap", "--only", "packages,files", "--yes"], { env, cwd: "/", terminal: true }))),
  ));

  if (applied.status !== 0) return yield* new OfficeError("System setup: mise bootstrap failed (above); fix it and rerun office setup");

  const after = yield* systemStatus(office, installed, mise, run);

  if (after.kind === "failed") return yield* new OfficeError(`System setup: applied, but couldn't check it:\n${list(after.problems)}`);

  if (after.kind === "pending") return yield* new OfficeError(`System setup: applied, but these are still pending:\n${list(after.pending)}`);

  yield* plain(() => say("applied, and nothing is left to do", "System setup: "));

  return "applied" satisfies SystemOutcome;
}, Effect.catchTag("PlatformError", platformFailure));

/** A line per package's verification, and whether every package that is set up verified. */
export type Verification = { ok: boolean; lines: string[] };

/** Runs each applying block's verify script in a fresh shell that has sourced only the office's environment file. */
export const verifySystems = Effect.fn("mise.verifySystems")(function* (office: Office, installed: GatheredPackage[], run: Run = runCommand) {
  if ((yield* notOurs(office)) !== undefined) return { ok: true, lines: [] } satisfies Verification;

  const lines: string[] = [];
  let ok = true;
  const folder = yield* plain(() => home());
  const envFile = yield* plain(() => envFilePath());
  const keep: string[] = [];

  for (const name of ["USER", "LOGNAME", "LANG"]) {
    const value = yield* Config.option(Config.String(name)).pipe(Effect.orDie);

    if (Option.isSome(value)) keep.push(`${name}=${value.value}`);
  }

  for (const item of yield* applying(office, installed)) {
    const system = item.system;

    if (system?.verify === undefined) continue;

    let applied = yield* exists(envFile);

    for (const path of system.ready) if (applied && !(yield* exists(path))) applied = false;

    if (!applied) {
      lines.push(`package ${item.entry.name}: not verified, as its system setup isn't applied`);

      continue;
    }

    const result = yield* run(["env", "-i", `HOME=${folder}`, ...keep, "PATH=/usr/bin:/bin", "/bin/sh", "-c", '. "$1" && exec bash "$2"', "sh", envFile, join(item.dir, system.verify)], {});
    const said = (result.status === 0 ? result.stdout : result.stderr || result.stdout).trim().split("\n").at(-1) ?? "";

    if (result.status !== 0) ok = false;

    lines.push(`package ${item.entry.name}: ${result.status === 0 ? "verified" : "FAILED"}: ${said}`);
  }

  return { ok, lines } satisfies Verification;
}, Effect.catchTag("PlatformError", platformFailure));

/** The managed server's lifecycle, as the restart offer needs it. */
export type RestartOps<R = never> = { stale(): Effect.Effect<StaleServer | undefined, OfficeError, R>; restart(stale: StaleServer): Effect.Effect<number, OfficeError, R> };

/**
 * Offers to restart the office's managed server when it runs with older settings. Returns
 * "queue" when the user agreed from a terminal inside the server, so setup queues the restart last.
 */
// A plain generic function: a generic generator handed to Effect.fn loses its type parameter.
export const offerRestart = <R>(ask: Ask | undefined, ops: RestartOps<R>) => Effect.gen(function* () {
  const stale = yield* ops.stale();

  if (stale === undefined) return undefined;

  const what = `OpenCode (${stale.unit}, PID ${stale.pid}) serves with its previous settings, so changes to its environment, such as which browser agent-browser launches, reach sessions once it restarts`;
  const later = "rerun office setup to restart it; until then it keeps serving as before (office check shows the restart as pending, not as a failure)";

  if (ask === undefined) {
    yield* plain(() => say(`OpenCode: ${what}. Not restarted without a terminal: ${later}`));

    return undefined;
  }

  const inside = stale.inside ? " This terminal runs inside it, so the restart is queued as setup's last step and this terminal closes." : "";
  const answer = yield* plainPromise(() => ask(`${what}. Restart it now? Its sessions disconnect and reconnect.${inside} [yes/no]`));

  if (answer !== "yes") {
    yield* plain(() => say(`OpenCode: restart deferred; ${later}`));

    return undefined;
  }

  if (stale.inside) return "queue" as const;

  yield* plain(() => progress("restarting OpenCode"));

  const pid = yield* ops.restart(stale);

  yield* plain(() => say(`OpenCode: restarted; PID ${pid} serves with the current settings`));

  return undefined;
}).pipe(Effect.withSpan("mise.offerRestart"));
