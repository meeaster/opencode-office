// The `office` command: initialize, sync, check and run an office. See README.md.
import * as BunServices from "@effect/platform-bun/BunServices";
import { Cause, Config, Console, Effect, Exit, Runtime } from "effect";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";

import { changeText, isFailure, type Change } from "./lib/change.ts";
import { plain, plainPromise } from "./lib/plain.ts";
import { commandHelp, dispatchCommand, type Reader } from "./direct-commands.ts";
import { packageRoute, reservedWord } from "./command-table.ts";
import { officeInstructions } from "../packages/office/plugin/instructions.ts";
import { inspect } from "./features/opencode/inspect.ts";
import { updateAgentClis } from "./commands/agent-cli-update.ts";
import { check } from "./commands/check/run.ts";
import { down, releaseMachine, up } from "./commands/compose.ts";
import { contextReport } from "./commands/context.ts";
import { containerEnvText } from "./commands/env.ts";
import { credentials } from "./commands/executor.ts";
import { guiDev } from "./commands/gui.ts";
import { init, nextSteps } from "./commands/init.ts";
import { pair } from "./commands/pair.ts";
import { pin } from "./commands/pin.ts";
import { updatePackages } from "./commands/pins.ts";
import { finishSetup, setup } from "./commands/setup.ts";
import { sessionInstructions } from "./commands/session-instructions.ts";
import { runInContainer } from "./commands/shell.ts";
import { summarize, sync } from "./commands/sync.ts";
import { update } from "./commands/update.ts";
import { upgradeTools } from "./commands/upgrade.ts";
import { bump } from "./commands/bump.ts";
import { runToolPostinstalls } from "./features/tools/postinstall.ts";
import { serviceEnvironment } from "./features/machine/record.ts";
import { currentOffice, findOffice, type Office, OfficeError } from "./office.ts";
import { type Gathered, gatherPackages, problemLines } from "./gather.ts";
import { hasPublishedSet } from "./loader/installed/paths.ts";
import { bindReader, runReader } from "./loader/installed/reader.ts";
import { evaluateAdmission } from "./loader/publication/admission.ts";
import { restoreCallerEnv } from "./loader/worker.ts";
import { packageSecret } from "./features/compose/package-services.ts";
import { shutdownPackages } from "./loader/lifecycle/shutdown.ts";
import { emitEvent, runFullSync } from "./loader/lifecycle/full-sync.ts";
import { evaluateAccess } from "./loader/access.ts";
import { loadEffect } from "./loader/definitions/sdk.ts";
import { packageSessionText } from "./loader/lifecycle/session.ts";
import { divertStdout, writeResult } from "./command-stdout.ts";
import { decrypt } from "./features/secrets/secrets.ts";
import { onTerminal, reported, type Reporter, type Stage } from "./report/index.ts";
import { decode } from "./parse.ts";
import { Age } from "./schema.ts";
import { writeContainerWrappers } from "./features/tools/sfw.ts";
import { version } from "./tool.ts";
import { canonicalJson, readAppliedSettings } from "../sdk/applied-settings.ts";

const usage = `usage: office <command> [--office <dir>]

  init <dir> [--name <name>]   create an office from the template
  setup [--owner-email <email>] [--generate-age-key] [--install-deps] [--manage-machine]
                               guide resumable onboarding (explicit consent to create a host identity)
                               --install-deps authorizes host mise/SOPS/age (and gh) installs and
                               updates, using exact stable releases at least 3d old. office.yaml's
                               git block declares the commit identity and GitHub (credentials: gh).
                               --manage-machine lets a host-mode office link machine.toml and its
                               packages' tools into mise's global conf.d, as interactive setup asks;
                               it never covers the system packages the office declares, which setup
                               installs through mise only on a yes in a terminal
  executor credentials [--password-only]
                               deliberately reveal the stored encrypted owner login, even offline
  secrets get <package> <key>  write one declared, generated package secret to stdout
  secrets decrypt <file>       decrypt an office-relative SOPS JSON/YAML file to stdout as JSON
  settings get <package> --office <dir>
                               write the package's settings the office last applied to stdout as
                               JSON, read from its applied settings snapshot alone: no package is
                               loaded and office.yaml isn't read, so --office is required
  sync [--packages | --references | --release-machine]
                               clone and update references, install, restore and apply packages
                               (their sync functions, such as the skills package's deliveries, and
                               full-sync work, such as the repos package's checkouts), link a host-mode office's tools into mise's global conf.d,
                               deliver package plugins and install panels on the desktop app's
                               machine. --release-machine only removes every file the office
                               wrote on this machine, and its consent.
                               --packages applies packages at their declared pins without refreshing
                                references or separately declared plugin clones, or running
                                packages' full-sync work.
                                Each package's package.json names its definition (office.definition)
  packages update              move each package from another repository with a track to the
                               newest commit of its branch, or of its highest stable SemVer tag
                               matching a pattern such as v2.*, and record the commit as its ref;
                               move the office.lock commit of each untracked tag or branch ref to
                               where it points now, then apply them as sync does. It syncs nothing
                               else, and office sync applies pins without moving them
  check                        report drift from office.yaml and the tool, the running
                               containers and opted-in managed OpenCode, the applied settings
                               included; it writes nothing (office sync publishes them)
  refresh [--verbose]          update tracked package pins and the office.lock commits of
                               untracked package refs, run office skills update when the skills
                               package is selected, run a full sync, start services with
                               ordinary up, then check office health
  instructions [folder]        print the office guidance a session started in <folder> gets
  instructions --session <id>  print each stored instruction entry from a running OpenCode server
  instructions --packages      print the text packages add to every new OpenCode and Claude Code
                               session, from the settings the last sync applied
  opencode inspect [folder]    list office-local native config and plugin sources on disk (offline)
  context --model <provider/model#variant>
                               measure the tokens the office adds to the first request of a
                               session in the current folder, against an empty folder, on the
                               running host-mode OpenCode server. Repeat --model to compare models
  up [--upgrade] [--refresh] | down
                               start or stop this office's containers. up runs the versions it
                               last applied; --upgrade applies office.yaml's newer ones;
                               --refresh rebuilds the opencode image with current Debian
                               packages, which a weekly timer runs in container mode.
                               With managed host OpenCode, up starts it, --upgrade queues a
                               restart or takeover, and down stops it
  shell                        open a shell in the running opencode container, in the folder
                               matching this one
  exec -- <command...>         run one command there the same way, with its stdin and exit status
  pin                          write office.lock's runtime pins for the versions office.yaml pins
  pair [--origin <url>]        print a one-time link that connects the OpenCode app or a browser
  gui dev <package>            install a local package's panel on the desktop app's machine each
                               time its build writes the bundle
  bump                         select a release of each mise tool the packages require, at least
                               minimum_release_age old (or a package entry's own), and record it
                               in office.lock; installs nothing. machine.toml's exact pins are held
  tools postinstall [<package>] [--force]
                               run pending host tool postinstall scripts; --force reruns them
  upgrade-tools [--commit] [--apply]
                               bump exact pins in mise.toml files, machine.toml,
                               machine.packages.toml and office.yaml's tools to releases at
                               least minimum_release_age old (or a runtime's own).
                               --commit commits the changes; --apply runs up --upgrade, even when the pins
                               were already current
  update [--check] [--minimum-release-age <age> | --version <release>]
                               replace this office executable with the newest eligible release
                               (minimum age: 0d by default), or exactly <release>; --check only reports.
                               Offices pick it up with office sync and office up; it never
                               changes office.yaml's tools
  env --container              print the opencode container's environment file: the Socket
                                Firewall wrappers on PATH and package managers' and mise's release ages
  env host-service <name> --office <absolute-dir>
                               unit startup: print the recorded installer's verified environment,
                               or nothing if it does not own the machine
  sfw-wrappers                 the image's build: write the Socket Firewall wrappers into
                               /usr/local/lib/office/sfw

  --version                    print the version and the commit this office was built from
  --verbose                    show all check results in a terminal; with plain progress, show
                               every subprocess line, not only a failed command's last lines

Commands other than init and update act on the office in the current folder or above it, or
--office.`;

const updateUsage = "usage: office update [--check] [--minimum-release-age <age> | --version <release>]";
const settingsUsage = "usage: office settings get <package> --office <dir>";
const inspectUsage = "usage: office opencode inspect [folder] [--office <dir>]";

type Flags = ReturnType<typeof commandArgs>["values"];

const write = (text: string) => Effect.sync(() => {
  process.stdout.write(text);
});

const exitStatus = (status: number) => Effect.sync(() => {
  process.exitCode = status;
});

const officeAt = (flags: { office?: string }) => plain(() => currentOffice(flags));

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** `office update`'s own options: its --version names a release, unlike the global --version. */
const updateCommand = Effect.fnUntraced(function* (args: string[]) {
  const { values: flags } = yield* Effect.try({
    try: () => parseArgs({
      args,
      options: { check: { type: "boolean" }, "minimum-release-age": { type: "string" }, version: { type: "string" }, help: { type: "boolean", short: "h" } },
    }),
    catch: error => new OfficeError(`${messageOf(error)}\n${updateUsage}`),
  });

  if (flags.help) return yield* Console.log(updateUsage);

  const minimumAge = flags["minimum-release-age"] ?? "0d";

  if (flags.version !== undefined && flags["minimum-release-age"] !== undefined) {
    return yield* new OfficeError(`--version installs that exact release, whatever its age, so it takes no --minimum-release-age\n${updateUsage}`);
  }

  if (!decode(Age, minimumAge).ok) return yield* new OfficeError(`--minimum-release-age must be an age such as 36h, 1d or 2w, not ${minimumAge}`);

  yield* plainPromise(() => update({ check: flags.check === true, age: minimumAge, version: flags.version }));
});

/**
 * `office settings get`: one package's applied settings, from the snapshot of the office --office
 * names. It runs before discovery, so nothing is repaired, gathered or parsed on its way.
 */
const settingsCommand = Effect.fnUntraced(function* (args: string[]) {
  const { values: flags, positionals } = yield* Effect.try({
    try: () => parseArgs({ args, allowPositionals: true, options: { office: { type: "string" }, help: { type: "boolean", short: "h" } } }),
    catch: error => new OfficeError(`${messageOf(error)}\n${settingsUsage}`),
  });

  if (flags.help) return yield* Console.log(settingsUsage);

  if (positionals.length !== 2 || positionals[0] !== "get" || !flags.office) return yield* new OfficeError(settingsUsage);

  const settings = yield* readAppliedSettings(flags.office, positionals[1]).pipe(Effect.mapError(error => new OfficeError(error.message)));

  yield* write(`${canonicalJson(settings, 2)}\n`);
});

/**
 * The words of `office settings`, with any `--office` given before it, as the established
 * `office --office <dir> <command>` form puts it, moved after them; undefined for another command.
 */
function settingsArgs(args: string[]): string[] | undefined {
  let index = 0;

  while (args[index] === "--office" || args[index]?.startsWith("--office=")) index += args[index] === "--office" ? 2 : 1;

  return args[index] === "settings" ? [...args.slice(index + 1), ...args.slice(0, index)] : undefined;
}

function commandArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      office: { type: "string" },
      session: { type: "string" },
      model: { type: "string", multiple: true },
      name: { type: "string" },
      "owner-email": { type: "string" },
      "generate-age-key": { type: "boolean" },
      "install-deps": { type: "boolean" },
      "manage-machine": { type: "boolean" },
      "release-machine": { type: "boolean" },
      "password-only": { type: "boolean" },
      references: { type: "boolean" },
      packages: { type: "boolean" },
      upgrade: { type: "boolean" },
      force: { type: "boolean" },
      apply: { type: "boolean" },
      commit: { type: "boolean" },
      refresh: { type: "boolean" },
      container: { type: "boolean" },
      origin: { type: "string" },
      version: { type: "boolean" },
      verbose: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
}

/** The office at or above `start`, or undefined when there is none. */
const foundOffice = (start: string) => plain(() => findOffice(start)).pipe(Effect.orElseSucceed(() => undefined));

/** Says no command matched `words`, and when the office has no published package set, that sync publishes one. */
const unknownCommand = Effect.fnUntraced(function* (dir: string | undefined, words: readonly string[], failures: readonly string[]) {
  const unpublished = dir !== undefined && words[0] !== undefined && !reservedWord(words[0]) && !(yield* plain(() => hasPublishedSet(dir)));
  const failed = failures.length ? `; packages that failed to load, one of which may provide it: ${failures.join("; ")}` : "";

  yield* Console.error(`Unknown command or options: ${words.join(" ")}; see office --help${unpublished ? ". Package commands load once office sync publishes a package set: run office sync" : ""}${failed}`);
  yield* exitStatus(2);
});

/** What progress commands show first: the office, its mode and its folder. */
function officeContext(office: Office, home: string): string {
  const dir = office.dir === home || office.dir.startsWith(`${home}/`) ? `~${office.dir.slice(home.length)}` : office.dir;

  return `office ${office.name} · ${office.opencode.mode} mode · ${dir}`;
}

/**
 * Runs `body` with a reporter (`reported`), as the Effect it is, with this program's services. The
 * reporter is still plain: it gets a body that returns a Promise and reports how that ends.
 */
function withReporter<R>(command: Parameters<typeof reported>[0], office: Office, body: (reporter: Reporter) => Effect.Effect<void, OfficeError, R>, options: { verbose?: boolean }) {
  return Effect.gen(function* () {
    const home = yield* Config.String("HOME").pipe(Config.withDefault(homedir()));
    const run = Effect.runPromiseWith(yield* Effect.context<R>());

    yield* plainPromise(() => reported(command, officeContext(office, home), reporter => run(body(reporter)), options));
  });
}

/**
 * Refresh's skills step: with the skills package selected, its `skills update` runs as the package
 * command it is, in a reader bound to the published package set, and a failure stops refresh.
 * Without the package there is nothing to update.
 */
const refreshSkills = Effect.fnUntraced(function* (office: Office, stage: Stage) {
  if (!office.packages.some(entry => entry.name === "skills")) return stage.done("the skills package isn't selected");

  stage.detail("office skills update");
  const status = yield* plainPromise(() => runReader(office.dir, ["skills", "update"]));

  if (status !== 0) {
    stage.fail(status === undefined ? "no package set is published yet" : "office skills update failed");

    return yield* new OfficeError(status === undefined ? "run office sync first: no package set is published, so office skills update can't run" : "office skills update failed, so refresh stopped; fix the failure above and run office refresh again");
  }

  stage.done("office skills update finished");
});

const finishSync = Effect.fnUntraced(function* (stage: Stage, changes: Change[]) {
  const summary = summarize(changes);

  if (changes.some(isFailure)) {
    stage.fail(summary);

    return yield* new OfficeError("Fix the sync failures above and run the command again");
  }

  stage.done(summary);
});

const checkStage = Effect.fnUntraced(function* (office: Office, reporter: Reporter, verbose: boolean, gathered?: Gathered) {
  const stage = reporter.stage("Health check", { key: "check" });
  const ok = yield* plainPromise(() => check(office, reporter.interactive ? stage : undefined, verbose, gathered));

  if (!reporter.interactive) {
    if (ok) stage.done("office check passed");
    else stage.fail("office check found problems");
  }

  if (!ok) return yield* new OfficeError("Fix the reported checks and run office check again");
});

/**
 * Runs each package's `down` in a shutdown reader bound to the published package set; returns
 * whether every package took part. Neither a reader that can't start nor one that fails stops the
 * caller, which runs the office's own shutdown next.
 */
const packageShutdown = Effect.fnUntraced(function* (office: Office) {
  // Down skips discovery so a broken package set can't stop it; still never pin or import through a redirected folder.
  const started = yield* Effect.exit(plainPromise(() => runReader(office.dir, ["--shutdown", office.dir])));

  if (Exit.isFailure(started)) {
    yield* Console.error(`office: the packages' shutdown couldn't start: ${messageOf(Cause.squash(started.cause))}`);

    return false;
  }

  if (started.value === undefined) {
    yield* Console.log("office: no package set is published, so no package took part in the shutdown");

    return true;
  }

  return started.value === 0;
});

/**
 * The office the container runs, for its environment file. At image build there is none, and an
 * office.yaml that doesn't read must not keep the container from starting, so both get the defaults.
 */
const containerOffice = Effect.fnUntraced(function* (flags: { office?: string }) {
  const read = yield* Effect.exit(officeAt(flags));

  if (Exit.isSuccess(read)) return read.value;

  if (flags.office !== undefined) yield* Console.error(`office: ${messageOf(Cause.squash(read.cause))}; the container's environment takes the defaults, with the Socket Firewall on`);

  return undefined;
});

/** The worker flags a reader or evaluator process starts with; undefined when this process is the first. */
const workerFlags = Effect.fnUntraced(function* (args: string[]) {
  const reader = args[0] === "--package-reader";
  const admission = args[0] === "--package-admission";
  const access = args[0] === "--package-access";

  // An evaluator gives the processes it starts the caller's BUN_OPTIONS, not its own.
  if (reader || admission || access) yield* Effect.sync(restoreCallerEnv);

  if (admission) return yield* plainPromise(() => evaluateAdmission(args[1])).pipe(Effect.as({ done: true as const }));

  if (access) return yield* plainPromise(() => evaluateAccess(args[1])).pipe(Effect.as({ done: true as const }));

  if (!reader) return { done: false as const, args, bound: undefined };

  // Only a reader, bound to a published package set, loads packages for commands and help.
  const [, dir, ...rest] = args;
  yield* plain(() => bindReader(dir));
  const bound: Reader = { dir };

  if (rest[0] === "--finish-setup" && rest[1] === dir) {
    const office = yield* officeAt({ office: dir });

    yield* withReporter("setup", office, reporter => plainPromise(() => finishSetup(office, rest[2] === "shell", rest[3] || undefined, reporter)), { verbose: rest[4] === "verbose" });

    return { done: true as const };
  }

  if (rest[0] === "--shutdown" && rest[1] === dir) {
    const office = yield* officeAt({ office: dir });

    if (!(yield* plainPromise(() => shutdownPackages(office)))) yield* exitStatus(1);

    return { done: true as const };
  }

  if (rest[0] === "--full-sync" && rest[1] === dir) {
    const office = yield* officeAt({ office: dir });

    yield* plainPromise(() => runFullSync(office, rest[2] === "verbose", emitEvent));

    return { done: true as const };
  }

  if (rest[0] === "--finish-refresh" && rest[1] === dir) {
    const office = yield* officeAt({ office: dir });
    const verbose = rest[2] === "verbose";

    yield* withReporter("refresh", office, reporter => Effect.gen(function* () {
      // One gathering for every step of the finishing reader, office up's included.
      const gathered = yield* plainPromise(() => gatherPackages(office, { machine: true }));
      const services = reporter.stage("Services", { key: "services" });
      services.done(yield* plainPromise(() => up(office, { gathered })));
      yield* checkStage(office, reporter, verbose, gathered);
      reporter.finish([]);
    }), { verbose });

    return { done: true as const };
  }

  return { done: false as const, args: rest, bound };
});

/** A package command: its words as typed, which never reach the CLI's own option parser. */
const packageCommand = Effect.fnUntraced(function* (args: string[], words: string[], office: string | undefined, bound: Reader | undefined) {
  if (bound) {
    const dispatched = yield* plainPromise(() => dispatchCommand(bound, words));

    if (!dispatched.found) yield* unknownCommand(bound.dir, words, dispatched.failures);

    return;
  }

  const found = yield* foundOffice(office ?? process.cwd());

  if (found) {
    const status = yield* plainPromise(() => runReader(found, args));

    if (status !== undefined) return yield* exitStatus(status);
  }

  yield* unknownCommand(found, words, []);
});

const main = Effect.gen(function* () {
  const worker = yield* workerFlags(process.argv.slice(2));

  if (worker.done) return;
  const { args, bound } = worker;

  if (args[0] === "update") return yield* updateCommand(args.slice(1));

  const settings = settingsArgs(args);

  if (settings) return yield* settingsCommand(settings);

  const route = yield* plain(() => packageRoute(args));

  if (route) return yield* packageCommand(args, route.words, route.office, bound);

  const { values: flags, positionals } = yield* Effect.sync(() => commandArgs(args)).pipe(
    Effect.catchDefect(error => args.includes("opencode") && args.includes("inspect") ? Effect.fail(new OfficeError(inspectUsage)) : Effect.die(error)),
  );
  const [command, ...rest] = positionals;

  if (flags.force && command !== "tools") return yield* new OfficeError("Unknown option '--force'");
  const inspectCommand = command === "opencode" && rest[0] === "inspect";

  // The office this first process found; unset in a reader.
  let dir: string | undefined;

  if (!bound && !flags.version && command !== "init") {
    dir = yield* foundOffice(flags.office ?? process.cwd());

    // Down's own shutdown can't depend on the package set: its reader is started on its own.
    const shutdown = command === "down" && !flags.help;

    // Help and bare `office` list package commands, so they load packages in the reader too.
    if (dir && !shutdown && (flags.help || command === undefined || !["sync", "refresh", "packages", "sfw-wrappers", "env"].includes(command))) {
      const found = dir;
      const status = yield* plainPromise(() => runReader(found, args));

      if (status !== undefined) return yield* exitStatus(status);
    }
  }

  if (flags.version) return yield* Console.log(version());

  if (inspectCommand) {
    if (flags.help) return yield* Console.log(inspectUsage);

    if (rest.length > 2 || Object.keys(flags).some(key => key !== "office")) return yield* new OfficeError(inspectUsage);

    return yield* Console.log((yield* plain(() => inspect(resolve(flags.office ?? ".", rest[1] ?? "."), flags.office))).join("\n"));
  }

  if (flags.help || command === undefined) {
    yield* Console.log(usage);
    const lines = bound ? yield* plainPromise(() => commandHelp(bound)) : [];

    if (lines.length) yield* Console.log(lines.join("\n"));

    return;
  }

  if (flags.session !== undefined && command !== "instructions") return yield* new OfficeError("--session is an option for office instructions");

  if (flags.packages && command !== "sync" && command !== "instructions") return yield* new OfficeError("--packages is an option for office sync and office instructions");

  if (flags.apply && command !== "upgrade-tools") return yield* new OfficeError("--apply is an option for office upgrade-tools");

  if (flags.commit && command !== "upgrade-tools") return yield* new OfficeError("--commit is an option for office upgrade-tools");

  if (flags.model !== undefined && command !== "context") return yield* new OfficeError("--model is an option for office context");

  yield* officeCommand(command, rest, flags, positionals, dir, bound);
});

/** One of the CLI's own commands, its flags checked against the command as far as the shared parser can. */
const officeCommand = Effect.fnUntraced(function* (command: string, rest: string[], flags: Flags, positionals: string[], dir: string | undefined, bound: Reader | undefined) {
  if (command === "init") {
    if (rest[0] === undefined) return yield* new OfficeError("usage: office init <dir> [--name <name>]");

    const { dir: created, changes } = yield* plainPromise(() => init(rest[0], flags.name));

    for (const line of changes) yield* Console.log(changeText(line));

    yield* Console.log(`created the office in ${created}`);
    yield* Console.log(nextSteps(created));
  } else if (command === "instructions" && flags.packages) {
    if (rest.length > 0 || flags.session !== undefined) return yield* new OfficeError("usage: office instructions --packages");

    // Without a published package set (and so outside a reader) no package adds text.
    if (bound) {
      // Whatever the packages print while they load goes to standard error; only the text is output.
      yield* plain(divertStdout);
      const office = yield* officeAt(flags);
      const text = yield* plainPromise(() => packageSessionText(office));

      yield* plain(() => writeResult(text));
    }
  } else if (command === "instructions") {
    if (rest.length > (flags.session === undefined ? 1 : 0)) return yield* new OfficeError("usage: office instructions [folder] | office instructions --session <id>");

    const { session } = flags;
    const text = session === undefined
      ? yield* plain(() => officeInstructions(resolve(rest[0] ?? flags.office ?? process.cwd())))
      : yield* officeAt(flags).pipe(Effect.flatMap(office => plainPromise(() => sessionInstructions(office, session))));

    if (text !== "") yield* Console.log(text);
  } else if (command === "context") {
    const { model } = flags;

    if (rest.length !== 0 || model === undefined) return yield* new OfficeError("usage: office context --model <provider/model#variant>");

    const office = yield* officeAt(flags);
    const report = yield* plainPromise(() => contextReport(office, process.cwd(), model));

    yield* Console.log(report.text);

    if (report.failed) yield* exitStatus(1);
  } else if (command === "sync") {
    if ([flags["release-machine"], flags.references, flags.packages].filter(Boolean).length > 1) return yield* new OfficeError("usage: office sync [--packages | --references | --release-machine]");

    if (flags["release-machine"]) {
      const office = yield* officeAt(flags);
      const changes = yield* plain(() => releaseMachine(office));

      for (const line of changes) yield* Console.log(changeText(line));

      if (changes.length === 0) yield* Console.log("already in sync");

      if (changes.some(isFailure)) yield* exitStatus(1);

      return;
    }

    const office = yield* officeAt(flags);
    const verbose = flags.verbose === true;

    yield* withReporter("sync", office, reporter => Effect.gen(function* () {
      const stage = flags.packages ? reporter.stage("Packages", { key: "packages" }) : reporter.stage("Repositories and packages", { key: "repos" });
      const changes = yield* plainPromise(() => sync(office, { scope: flags.packages ? "packages" : flags.references ? "references" : "all", stage, verbose }));
      yield* finishSync(stage, changes);
      reporter.finish([]);
    }), { verbose });
  } else if (command === "packages" && rest[0] === "update" && rest.length === 1) {
    const office = yield* officeAt(flags);

    yield* withReporter("packages update", office, reporter => Effect.gen(function* () {
      yield* plainPromise(() => updatePackages(office, reporter.stage("Remote packages", { key: "packages" })));
      reporter.finish([]);
    }), { verbose: flags.verbose === true });
  } else if (command === "refresh") {
    if (rest.length || Object.keys(flags).some(key => !["office", "verbose"].includes(key))) return yield* new OfficeError("usage: office refresh [--office <dir>] [--verbose]");
    const verbose = flags.verbose === true;
    const office = yield* officeAt(flags);

    yield* withReporter("refresh", office, reporter => Effect.gen(function* () {
      yield* plainPromise(() => updatePackages(office, reporter.stage("Remote packages", { key: "packages" }), { apply: false }));
      yield* refreshSkills(yield* officeAt(flags), reporter.stage("Skills", { key: "skills" }));
      const stage = reporter.stage("Repositories and packages", { key: "sync" });
      const synced = yield* officeAt(flags);

      yield* finishSync(stage, yield* plainPromise(() => sync(synced, { stage, verbose })));
      const status = yield* plainPromise(() => runReader(office.dir, ["--finish-refresh", office.dir, verbose ? "verbose" : ""]));

      if (status !== 0) return yield* new OfficeError("refresh did not complete with the installed package set");
    }), { verbose });
  } else if (command === "check") {
    const office = yield* officeAt(flags);
    const verbose = flags.verbose === true;

    if (onTerminal()) {
      yield* withReporter("check", office, reporter => Effect.gen(function* () {
        yield* checkStage(office, reporter, verbose);
        reporter.finish([]);
      }), { verbose });
    } else if (!(yield* plainPromise(() => check(office)))) yield* exitStatus(1);
  } else if (command === "up" || command === "upgrade-tools") {
    const office = yield* officeAt(flags);

    yield* withReporter(command, office, reporter => Effect.gen(function* () {
      if (command === "upgrade-tools") {
        yield* plainPromise(() => upgradeTools(office, reporter.stage("Tool pins", { key: "tools" }), { commit: flags.commit === true }));
      }

      if (command === "up" || flags.apply) {
        const stage = reporter.stage("Services", { key: "services" });
        const updated = command === "up" ? office : yield* officeAt(flags);

        stage.done(yield* plainPromise(() => up(updated, { upgrade: command === "upgrade-tools" || flags.upgrade === true, refresh: command === "up" && flags.refresh === true })));
      }

      reporter.finish([]);
    }), { verbose: flags.verbose === true });
  } else if (command === "setup") {
    const office = yield* officeAt(flags);
    const options = { ownerEmail: flags["owner-email"], generateAgeKey: flags["generate-age-key"] === true, installDeps: flags["install-deps"] === true, manageMachine: flags["manage-machine"] === true, verbose: flags.verbose === true };

    yield* withReporter("setup", office, reporter => plainPromise(() => setup(office, options, reporter)), { verbose: flags.verbose === true });
  } else if (command === "shell") {
    if (rest.length > 0) return yield* new OfficeError("usage: office shell (to run a command: office exec -- <command...>)");

    const office = yield* officeAt(flags);

    yield* exitStatus(yield* plain(() => runInContainer(office, undefined)));
  } else if (command === "exec") {
    if (rest.length === 0) return yield* new OfficeError("usage: office exec -- <command...>");

    const office = yield* officeAt(flags);

    yield* exitStatus(yield* plain(() => runInContainer(office, rest)));
  } else if (command === "executor" && rest[0] === "credentials") {
    const office = yield* officeAt(flags);

    yield* plain(() => credentials(office, flags["password-only"] === true));
  } else if (command === "secrets") {
    const [action, target, key] = rest;

    if (action === "get" && rest.length === 3) {
      yield* plainPromise(loadEffect);
      const office = yield* officeAt(flags);

      yield* write(yield* plain(() => packageSecret(office, target, key)));
    } else if (action === "decrypt" && rest.length === 2) {
      const office = yield* officeAt(flags);

      yield* write(yield* plain(() => decrypt(office, target)));
    } else return yield* new OfficeError("usage: office secrets get <package> <key> | office secrets decrypt <file>");
  } else if (command === "tools" && rest[0] === "postinstall") {
    if (rest.length > 2) return yield* new OfficeError("usage: office tools postinstall [<package>] [--force]");
    const office = yield* officeAt(flags);

    if (office.opencode.mode !== "host") return yield* new OfficeError("tool postinstall scripts do not run in container mode");
    const gathered = yield* plainPromise(() => gatherPackages(office));

    if (!gathered.complete) return yield* new OfficeError(`packages didn't load, so no postinstall ran: ${problemLines(gathered.problems).join("; ") || `not loaded: ${[...gathered.unread].join(", ")}`}; fix them and run office sync`);

    const failed = yield* plainPromise(() => runToolPostinstalls(office, gathered.packages, { owner: rest[1], force: flags.force }));

    if (failed.size > 0) yield* exitStatus(1);
  } else if (command === "bump") {
    if (rest.length > 0) return yield* new OfficeError("usage: office bump");
    const office = yield* officeAt(flags);
    const result = yield* plainPromise(() => bump(office));

    for (const line of result.lines) yield* Console.log(line);

    if (!result.ok) yield* exitStatus(1);
  } else if (command === "pin") {
    const office = yield* officeAt(flags);

    for (const line of yield* plainPromise(() => pin(office))) yield* Console.log(line);
  } else if (command === "pair") {
    const office = yield* officeAt(flags);

    yield* Console.log(yield* plainPromise(() => pair(office, flags.origin)));
  } else if (command === "down") {
    const office = yield* officeAt(flags);
    const packaged = yield* packageShutdown(office);

    yield* plain(() => down(office));

    if (!packaged) {
      yield* Console.error("office: the office's own shutdown completed, but not every package's (above)");
      yield* exitStatus(1);
    }
  } else if (command === "host-agent-cli-update" && rest.length === 0) {
    const office = yield* officeAt(flags);

    yield* exitStatus(yield* plainPromise(() => updateAgentClis(office)));
  } else if (command === "env" && flags.container === true) {
    const office = yield* containerOffice(flags);

    yield* write(yield* plain(() => containerEnvText(office)));
  } else if (command === "env" && rest[0] === "host-service") {
    const name = rest[1];
    const { office } = flags;

    if (rest.length !== 2 || !name || !office || !isAbsolute(office)) {
      return yield* new OfficeError("usage: office env host-service <name> --office <absolute-dir>");
    }

    yield* write(yield* plain(() => serviceEnvironment({ name, dir: office })));
  } else if (command === "sfw-wrappers") {
    for (const path of yield* plain(writeContainerWrappers)) yield* Console.log(`office: wrote ${path}`);
  } else if (command === "gui" && rest[0] === "dev") {
    const name = rest[1];

    if (name === undefined) return yield* new OfficeError("usage: office gui dev <package>");

    const office = yield* officeAt(flags);

    yield* plainPromise(() => guiDev(office, name));
  } else {
    // A first word of the CLI's own: a package name under it is reserved, and dispatch says so.
    const dispatched = Object.keys(flags).every(key => key === "office") && bound ? yield* plainPromise(() => dispatchCommand(bound, positionals)) : { found: false as const, failures: [] };

    if (!dispatched.found) yield* unknownCommand(dir, positionals, dispatched.failures);
  }
});

/**
 * A failure's message is the one line the user sees, on standard error, with exit status 1. A
 * defect is rethrown outside the runtime, so Bun reports it as it does any uncaught error.
 */
function rendered<R>(program: Effect.Effect<void, { readonly message: string }, R>): Effect.Effect<void, never, R> {
  return program.pipe(
    Effect.catch(error => Console.error(`office: ${error.message}`).pipe(Effect.andThen(exitStatus(1)))),
    Effect.catchDefect(defect => Effect.sync(() => {
      void Promise.reject(defect);
    })),
  );
}

// BunRuntime.runMain's handler would answer Ctrl+C by interrupting the program and exiting 130,
// before a reader the CLI forwards the signal to, or the reporter, has finished; so the CLI runs
// with no handler of the runtime's, and Ctrl+C keeps working as each part of it sets up.
const runMain = Runtime.makeRunMain(({ fiber, teardown }) => {
  fiber.addObserver(exit => teardown(exit, code => {
    if (code !== 0) process.exit(code);
  }));
});

runMain(rendered(main).pipe(Effect.provide(BunServices.layer)), { disableErrorReporting: true });
