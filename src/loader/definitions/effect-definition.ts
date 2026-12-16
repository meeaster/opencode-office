// Every definition and integration the loader reads, in the shape the call sites run: each
// function, a command's handler and a full-sync item's `run` included, returns an Effect that runs
// in a span named for the package and the function, gets only the platform services
// (`PackageServices`, which the CLI provides once), and fails with an Error whose message is the
// package's. A definition's inputs are what office builds for it; its setup fails when it built an
// Effect of its context and never ran it.
import { Console, Context, Effect, FileSystem, Path, Predicate, Schema, Tracer } from "effect";
import type { Duration } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { AppliedInputs, CheckInputs, Command, CommandInputs, Definition, DownInputs, FullSyncInputs, IntegrationContext, OnboardInputs, PackageInputs, PackageServices, PrepareSyncInputs, ResolutionInputs, Run, SettingsSchema, SetupContext, SyncInputs, UpInputs } from "../../../sdk/index.ts";
import { EffectSettings, MalformedSettings } from "../sources/manifest-schema.ts";
import type { Called } from "../sources/manifest-schema.ts";
import { ActiveTrace } from "../../lib/trace.ts";
import { Unrun } from "./unrun.ts";

type Settings = SettingsSchema["Type"];

function messageOf(error: unknown): string {
  if (Predicate.hasProperty(error, "message") && typeof error.message === "string") {
    return error.message;
  }

  return String(error);
}

/** A package's failure as the call sites read it: an Error with the package's message. */
function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(messageOf(error), { cause: error });
}

// Only the platform services reach a package's code, and the span it runs in and the tracing, whatever else its caller has.
const packageContext = Context.pick(Console.Console, FileSystem.FileSystem, Path.Path, ChildProcessSpawner.ChildProcessSpawner, Tracer.ParentSpan, Tracer.Tracer, ActiveTrace);

// A package process that ignores SIGTERM would hold its reader open for ever once office stops it;
// one that needs longer to stop says so with its own `forceKillAfter`.
const forceKillAfter: Duration.Input = "2 seconds";

/** `command` with the default grace before SIGKILL wherever it names none. */
function graced(command: ChildProcess.Command): ChildProcess.Command {
  if (ChildProcess.isPipedCommand(command)) {
    return ChildProcess.pipeTo(graced(command.left), graced(command.right), command.options);
  }

  if (command.options.forceKillAfter !== undefined) {
    return command;
  }

  return ChildProcess.make(command.command, command.args, { ...command.options, forceKillAfter });
}

/** The context package code runs in: the platform services, the spawner granting each child the default grace. */
function packageServices(context: Context.Context<FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>) {
  const spawner = Context.get(context, ChildProcessSpawner.ChildProcessSpawner);

  return Context.add(packageContext(context), ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(command => spawner.spawn(graced(command))));
}

/** A function a package gave, called with its receiver; returns a `Run` as the SDK declares, which is checked when it runs. */
export type PackageFunction<I> = (this: unknown, input: I) => Run<unknown>;

/** Whether `value` is a function; what it accepts and returns is up to its package. */
export function isPackageFunction<I>(value: unknown): value is PackageFunction<I> {
  return typeof value === "function";
}

/** `value` given to `wrap` when it is a function; anything else passes on for the parser to reject. */
function whenFunction<I, W>(value: unknown, wrap: (fn: PackageFunction<I>) => W) {
  return isPackageFunction<I>(value) ? wrap(value) : value;
}

/** `fn` called with `receiver` and `input`, run as the package's: a throw, a defect or anything but an Effect is its failure. */
function ran<I>(fn: PackageFunction<I>, receiver: unknown, input: () => I): Called {
  return Effect.suspend(() => {
    const returned = fn.call(receiver, input());

    // What a package's code returned can't show its requirements at run time: one that needs a service
    // it isn't given dies naming the service, which its caller reports as the function's failure.
    if (!Effect.isEffect(returned)) {
      return Effect.fail(new Error("it returned something other than an Effect"));
    }

    return returned.pipe(Effect.updateContext(packageServices));
  }).pipe(Effect.catchDefect(defect => Effect.fail(defect)), Effect.mapError(asError));
}

/** `ctx`, each Effect it builds tracked by `unrun`. */
function setupContext(ctx: SetupContext<Settings>, unrun: Unrun): SetupContext<Settings> {
  return {
    settings: ctx.settings,
    machineData: ctx.machineData,
    registry: handle => unrun.track(`registry ${handle.id}`, ctx.registry(handle)),
    add: (handle, value) => unrun.track(Unrun.addition(handle, value), ctx.add(handle, value)),
    providers: {
      selected: name => ctx.providers.selected(name),
      require: (name, what) => unrun.track(`providers.require ${name}`, ctx.providers.require(name, what)),
    },
  };
}

/** `setup` of a definition or integration called with `receiver` and the context `context` builds; one that leaves an Effect of it unrun fails, `subject` naming the setup. */
function trackedSetup<C>(subject: string, setup: PackageFunction<C>, receiver: unknown, context: (unrun: Unrun) => C): Called<void> {
  return Effect.suspend(() => {
    const unrun = new Unrun();

    return ran(setup, receiver, () => context(unrun)).pipe(Effect.andThen(() => {
      const left = unrun.left();

      return left.length ? Effect.fail(new Error(`${subject} built Effects it never ran: ${left.join(", ")}; each needs yield* to take effect`)) : Effect.void;
    }));
  });
}

/** What a definition declares as its settings: its struct, or what stands for a value that isn't one. */
function declaredSettings(settings: SettingsSchema | undefined) {
  if (settings === undefined) {
    return undefined;
  }

  return Schema.isSchema(settings) && Predicate.isObjectKeyword(settings.fields) ? new EffectSettings(settings) : new MalformedSettings("must be a Schema.Struct from effect");
}

function isList<T>(value: T): value is T & ReadonlyArray<unknown> {
  return Array.isArray(value);
}

/** The items a `fullSync` succeeded with, each `run` read once and returning a Called; anything else is left for full sync to reject. */
function calledItems(items: unknown, name: string) {
  if (!isList(items)) {
    return items;
  }

  return items.map(each => {
    if (!Predicate.hasProperty(each, "run")) {
      return each;
    }
    const { run, ...rest } = each;

    if (!isPackageFunction<(line: string) => void>(run)) {
      return each;
    }
    const item = "item" in each ? String(each.item) : "";

    return { ...rest, run: (output: (line: string) => void) => ran(run, each, () => output).pipe(Effect.withSpan(`package.${name}.fullSync.item`, { attributes: { item } })) };
  });
}

type AppliedRun = (this: unknown, inputs: AppliedInputs, arg: unknown) => Run<unknown>;

function isAppliedRun(value: unknown): value is AppliedRun {
  return typeof value === "function";
}

/** Package `name`'s applied capabilities, each `run` read once and returning a Called in its span; anything else is left for the parser to reject. */
function wrapApplied(name: string, applied: unknown) {
  if (!isList(applied)) {
    return applied;
  }

  return applied.map(each => {
    if (!Predicate.hasProperty(each, "run") || !isAppliedRun(each.run)) {
      return each;
    }
    const { run, ...rest } = each;
    const id = "id" in each ? String(each.id) : "";
    const call = function (this: unknown, [inputs, arg]: readonly [AppliedInputs, unknown]) {
      return run.call(this, inputs, arg);
    };

    return { ...rest, run: (inputs: AppliedInputs, arg: unknown) => ran(call, each, () => [inputs, arg] as const).pipe(Effect.withSpan(`package.${name}.applied`, { attributes: { id } })) };
  });
}

/** A command's handlers, read as values: a package may give anything. */
type CommandHandlers = { readonly result?: unknown; readonly run?: unknown };

/** A command of package `name` under `route`, each of its handlers, `result` and `run`, read once and returning a Called in its span. */
function wrapCommand(name: string, route: string, command: Command<Settings>) {
  const handlers: CommandHandlers = command;
  const { result, run, ...rest } = handlers;
  const wrap = (handler: "result" | "run", value: unknown) => whenFunction(value, (fn: PackageFunction<CommandInputs<Settings>>) => (inputs: CommandInputs<Settings>) => ran(fn, command, () => inputs).pipe(Effect.withSpan(`package.${name}.command`, { attributes: { command: route, handler } })));
  const wrapped = { ...rest };

  if ("result" in command) {
    Object.assign(wrapped, { result: wrap("result", result) });
  }
  if ("run" in command) {
    Object.assign(wrapped, { run: wrap("run", run) });
  }

  return wrapped;
}

function wrapCommands(name: string, commands: Definition<SettingsSchema>["commands"]) {
  if (!Predicate.isObjectKeyword(commands) || isList(commands)) {
    return commands;
  }

  return Object.fromEntries(Object.entries(commands).map(([route, command]) => [route, Predicate.isObjectKeyword(command) ? wrapCommand(name, route, command) : command]));
}

/** A definition's fields as read once: each function a value, as a package may give anything. */
type DefinitionFields = Omit<Definition<SettingsSchema>, "setup" | "resolve" | "requireResolved" | "prepareSync" | "sync" | "fullSync" | "check" | "up" | "onboard" | "down" | "applied"> & {
  readonly setup?: unknown;
  readonly resolve?: unknown;
  readonly requireResolved?: unknown;
  readonly prepareSync?: unknown;
  readonly sync?: unknown;
  readonly fullSync?: unknown;
  readonly check?: unknown;
  readonly up?: unknown;
  readonly onboard?: unknown;
  readonly down?: unknown;
  readonly applied?: unknown;
};

/**
 * `definition` in the shape the parser and the call sites read: its settings as
 * `EffectSettings`, and each function, a command's handler included, read once, called with its
 * receiver and returning a Called in a span named for package `name`. A field that isn't a function
 * is passed on as it is, for the parser to reject.
 */
export function effectDefinition(name: string, definition: Definition<SettingsSchema>) {
  const fields: DefinitionFields = definition;
  const { settings, commands, setup, resolve, requireResolved, prepareSync, sync, fullSync, check, up, onboard, down, applied, ...rest } = fields;
  const span = (what: string) => Effect.withSpan(`package.${name}.${what}`);
  const lifecycle = <I>(what: string, value: unknown) => whenFunction(value, (fn: PackageFunction<I>) => (inputs: I) => ran(fn, definition, () => inputs).pipe(span(what)));

  return {
    ...rest,
    settings: declaredSettings(settings),
    commands: wrapCommands(name, commands),
    setup: whenFunction(setup, (fn: PackageFunction<SetupContext<Settings>>) => (ctx: SetupContext<Settings>) => trackedSetup("its setup", fn, definition, unrun => setupContext(ctx, unrun)).pipe(span("setup"))),
    resolve: lifecycle<PackageInputs<Settings>>("resolve", resolve),
    requireResolved: lifecycle<ResolutionInputs<Settings>>("requireResolved", requireResolved),
    prepareSync: whenFunction(prepareSync, (fn: PackageFunction<PrepareSyncInputs<Settings>>) => (inputs: PrepareSyncInputs<Settings>) =>
      ran(fn, definition, () => inputs).pipe(Effect.flatMap(result => {
        const publish = Predicate.hasProperty(result, "publish") && result.publish;
        return isPackageFunction<SyncInputs>(publish)
          ? Effect.succeed((inputs: SyncInputs) => ran(publish, result, () => inputs).pipe(span("publish")))
          : Effect.fail(new Error("expected a publish function"));
      }), Effect.catchDefect(defect => Effect.fail(asError(defect))), span("prepareSync"))),
    sync: lifecycle<SyncInputs<Settings>>("sync", sync),
    fullSync: whenFunction(fullSync, (fn: PackageFunction<FullSyncInputs<Settings>>) => (inputs: FullSyncInputs<Settings>) => ran(fn, definition, () => inputs).pipe(Effect.map(items => calledItems(items, name)), span("fullSync"))),
    check: lifecycle<CheckInputs<Settings>>("check", check),
    up: lifecycle<UpInputs<Settings>>("up", up),
    onboard: lifecycle<OnboardInputs<Settings>>("onboard", onboard),
    down: lifecycle<DownInputs<Settings>>("down", down),
    applied: wrapApplied(name, applied),
  };
}

/** An integration's `setup`, read once, as the loader runs it for package `name`, called with `integration`: its context tracks what it builds, as a package's setup's does. */
export function integrationSetup(name: string, provider: string, integration: unknown, setup: PackageFunction<IntegrationContext<Settings>>) {
  const span = Effect.withSpan(`package.${name}.integration.setup`, { attributes: { provider } });

  return (ctx: IntegrationContext<Settings>): Effect.Effect<void, unknown, PackageServices> => {
    return trackedSetup("it", setup, integration, (unrun): IntegrationContext<Settings> => ({ settings: ctx.settings, machineData: ctx.machineData, add: (handle, value) => unrun.track(Unrun.addition(handle, value), ctx.add(handle, value)) })).pipe(span);
  };
}
