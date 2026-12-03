// Every definition and integration the loader reads, in the shape the call sites run: each
// function, a command's handler and a full-sync item's `run` included, returns an Effect that runs
// in a span named for the package and the function, gets only the platform services
// (`PackageServices`, which the CLI provides once), and fails with an Error whose message is the
// package's. A definition's inputs are what office builds for it; its setup fails when it built an
// Effect of its context and never ran it.
import { Context, Effect, FileSystem, Path, Schema, Tracer } from "effect";
import type { Duration } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { CheckInputs, CommandInputs, Definition, DownInputs, FullSyncInputs, IntegrationContext, PackageServices, Run, SettingsSchema, SetupContext, SyncInputs, UpInputs } from "../../../sdk/index.ts";
import { EffectSettings, MalformedSettings } from "../sources/manifest-schema.ts";
import type { Called } from "../sources/manifest-schema.ts";
import { ActiveTrace } from "../../lib/trace.ts";
import { Unrun } from "./unrun.ts";

type Settings = SettingsSchema["Type"];

function messageOf(error: unknown): string {
  if (error instanceof Object && "message" in error && typeof error.message === "string") {
    return error.message;
  }

  return String(error);
}

/** A package's failure as the call sites read it: an Error with the package's message. */
function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(messageOf(error), { cause: error });
}

// Only the platform services reach a package's code, and the span it runs in and the tracing, whatever else its caller has.
const packageContext = Context.pick(FileSystem.FileSystem, Path.Path, ChildProcessSpawner.ChildProcessSpawner, Tracer.ParentSpan, Tracer.Tracer, ActiveTrace);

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
  const { spawn } = Context.get(context, ChildProcessSpawner.ChildProcessSpawner);

  return Context.add(packageContext(context), ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(command => spawn(graced(command))));
}

// What a package's code returned can't show its requirements at run time: one that needs a service
// it isn't given dies naming the service, which its caller reports as the function's failure.
function isEffect(value: unknown): value is Run<unknown> {
  return Effect.isEffect(value);
}

/** What `call`, a function of a definition, returns, run as the package's: a throw, a defect or anything but an Effect is its failure. */
function ran(call: () => unknown): Called {
  return Effect.suspend(() => {
    const returned = call();

    if (!isEffect(returned)) {
      return Effect.fail(new Error("it returned something other than an Effect"));
    }

    return returned.pipe(Effect.updateContext(packageServices));
  }).pipe(Effect.catchDefect(defect => Effect.fail(defect)), Effect.mapError(asError));
}

/** `ctx`, each Effect it builds tracked by `unrun`. */
function setupContext(ctx: SetupContext<Settings>, unrun: Unrun): SetupContext<Settings> {
  return {
    settings: ctx.settings,
    registry: handle => unrun.track(`registry ${handle.id}`, ctx.registry(handle)),
    add: (handle, value) => unrun.track(Unrun.addition(handle, value), ctx.add(handle, value)),
    providers: {
      selected: name => ctx.providers.selected(name),
      require: (name, what) => unrun.track(`providers.require ${name}`, ctx.providers.require(name, what)),
    },
  };
}

/** `setup` of a definition or integration run with the context `context` builds; one that leaves an Effect of it unrun fails, `subject` naming the setup. */
function trackedSetup(subject: string, run: (unrun: Unrun) => unknown): Called<void> {
  return Effect.suspend(() => {
    const unrun = new Unrun();

    return ran(() => run(unrun)).pipe(Effect.andThen(() => {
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

  return Schema.isSchema(settings) && settings.fields instanceof Object ? new EffectSettings(settings) : new MalformedSettings("must be a Schema.Struct from effect");
}

/** The items a `fullSync` succeeded with, each `run` returning a Called; anything else is left for full sync to reject. */
function calledItems(items: unknown, name: string): unknown {
  if (!Array.isArray(items)) {
    return items;
  }

  return items.map((each: unknown) => {
    if (!(each instanceof Object) || !("run" in each)) {
      return each;
    }
    const { run } = each;
    const item = "item" in each ? String(each.item) : "";

    return typeof run === "function" ? { ...each, run: (output: (line: string) => void) => ran(() => Reflect.apply(run, each, [output])).pipe(Effect.withSpan(`package.${name}.fullSync.item`, { attributes: { item } })) } : each;
  });
}

/** A field's value when it is a function: its declared type, or any function for a value read without one. */
type Callable<F> = unknown extends F ? (...args: Array<never>) => unknown : Extract<F, (...args: Array<never>) => unknown>;

function isCallable<F>(value: F): value is F & Callable<F> {
  return typeof value === "function";
}

/** A field of a definition: when it is a function, `wrap` of it; anything else passes on for the parser to reject. */
function fn<F>(value: F, wrap: (run: Callable<F>) => unknown): unknown {
  return isCallable(value) ? wrap(value) : value;
}

function commandsOf(commands: unknown, wrap: (route: string, command: object) => unknown): unknown {
  if (!(commands instanceof Object) || Array.isArray(commands)) {
    return commands;
  }

  return Object.fromEntries(Object.entries(commands).map(([route, command]: [string, unknown]) => [route, command instanceof Object ? wrap(route, command) : command]));
}

/** A command of package `name` under `route`, each of its handlers, `result` and `run`, given to `wrap` with its span. */
function wrapCommand(name: string, route: string, command: object, wrap: (handler: (...args: Array<never>) => unknown) => (inputs: CommandInputs) => Called): object {
  const handlers = Object.fromEntries((["result", "run"] as const).flatMap(handler => {
    if (!(handler in command)) {
      return [];
    }
    const span = Effect.withSpan(`package.${name}.command`, { attributes: { command: route, handler } });

    return [[handler, fn(Reflect.get(command, handler), run => (inputs: CommandInputs) => wrap(run)(inputs).pipe(span))]];
  }));

  return { ...command, ...handlers };
}

/**
 * `definition` in the shape the parser and the call sites read: its settings as
 * `EffectSettings`, and each function, a command's handler included, returning a Called in a span
 * named for package `name`. A field that isn't a function is passed on as it is, for the parser to reject.
 */
export function effectDefinition(name: string, definition: Definition<SettingsSchema>): object {
  const { settings, commands, setup, sync, fullSync, check, up, down, ...rest } = definition;
  const span = (what: string) => Effect.withSpan(`package.${name}.${what}`);

  return {
    ...rest,
    settings: declaredSettings(settings),
    commands: commandsOf(commands, (route, command) => wrapCommand(name, route, command, run => inputs => ran(() => Reflect.apply(run, command, [inputs])))),
    setup: fn(setup, run => (ctx: SetupContext<Settings>) => trackedSetup("its setup", unrun => run.call(definition, setupContext(ctx, unrun))).pipe(span("setup"))),
    sync: fn(sync, run => (inputs: SyncInputs) => ran(() => run.call(definition, inputs)).pipe(span("sync"))),
    fullSync: fn(fullSync, run => (inputs: FullSyncInputs) => ran(() => run.call(definition, inputs)).pipe(Effect.map(items => calledItems(items, name)), span("fullSync"))),
    check: fn(check, run => (inputs: CheckInputs) => ran(() => run.call(definition, inputs)).pipe(span("check"))),
    up: fn(up, run => (inputs: UpInputs) => ran(() => run.call(definition, inputs)).pipe(span("up"))),
    down: fn(down, run => (inputs: DownInputs) => ran(() => run.call(definition, inputs)).pipe(span("down"))),
  };
}

/** An integration's `setup`, read once, as the loader runs it for package `name`: its context tracks what it builds, as a package's setup's does. */
export function integrationSetup(name: string, provider: string, integration: object, setup: (...args: Array<never>) => unknown) {
  const span = Effect.withSpan(`package.${name}.integration.setup`, { attributes: { provider } });

  return (ctx: IntegrationContext<Settings>): Effect.Effect<void, unknown, PackageServices> => {
    return trackedSetup("it", unrun => {
      const context: IntegrationContext<Settings> = { settings: ctx.settings, add: (handle, value) => unrun.track(Unrun.addition(handle, value), ctx.add(handle, value)) };

      return Reflect.apply(setup, integration, [context]);
    }).pipe(span);
  };
}
