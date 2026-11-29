// A definition or integration made with `Package.define` or `Package.integration`, run through the
// call sites the loader shares with legacy ones: each of its functions becomes one that returns a
// Promise, running its Effect with the platform services, and each capability on its inputs an
// Effect around the plain one office implements. Every such wrapper is here, so converting the
// loader to Effect changes only this module's inside.
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type Command, type Definition, type EntrySchema, ExecutorRequestError, type ExecutorAccess, type FullSyncInputs, type Host, type IntegrationContext, type PackageInputs, PackageError, type RegistryDefinition, type Run, type SettingsSchema, type SetupContext } from "../../../sdk/index.ts";
import type * as Legacy from "../../../sdk/legacy.ts";
import { EffectSettings, MalformedSettings } from "../sources/manifest-schema.ts";
import type { SettingValue } from "../../schema.ts";

/** A registry handle of either API, as `ctx.registry` takes it. */
export type RegistryHandle = RegistryDefinition<EntrySchema> | Legacy.RegistryDefinition<Legacy.RegistryEntry>;

/** The setup context office implements: plain functions, taking a handle of either API. */
export type PlainSetupContext = {
  readonly settings: Record<string, SettingValue>;
  registry(handle: RegistryHandle): void;
  add(handle: { readonly id: string }, value: unknown): void;
  readonly providers: {
    selected(name: string): boolean;
    require(name: string, what: string): void;
  };
};

type Settings = SettingsSchema["Type"];

function messageOf(error: unknown): string {
  if (error instanceof Object && "message" in error && typeof error.message === "string") return error.message;

  return String(error);
}

// What a package's code returned can't show its requirements at run time: one that needs a service
// it isn't given dies naming the service, which its caller reports as the function's failure.
function isEffect(value: unknown): value is Run<unknown> {
  return Effect.isEffect(value);
}

/**
 * Runs what a package's function returned as an Effect with the platform services; each caller
 * checks the value it succeeds with. A failure rejects with an Error whose message is the
 * failure's: `Effect.runPromise` rejects with the failure itself, which need only have a message.
 */
export async function runEffect(effect: unknown): Promise<unknown> {
  if (!isEffect(effect)) throw new Error("it returned something other than an Effect");

  try {
    return await Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));
  } catch (error) {
    throw error instanceof Error ? error : new Error(messageOf(error), { cause: error });
  }
}

const failure = (error: unknown) => new PackageError({ message: messageOf(error) });

function attempt<A>(run: () => A): Effect.Effect<A, PackageError> {
  return Effect.try({ try: run, catch: failure });
}

function host({ timers }: Legacy.Host): Host {
  return { timers: { set: wanted => attempt(() => timers.set(wanted)), clear: () => attempt(() => timers.clear()), status: () => attempt(() => timers.status()) } };
}

/** A request's failure, keeping the numeric `status` Executor answered with. */
function requestFailure(error: unknown) {
  const message = messageOf(error);

  return error instanceof Object && "status" in error && typeof error.status === "number" ? new ExecutorRequestError({ message, status: error.status }) : new ExecutorRequestError({ message });
}

function executor(access: Legacy.ExecutorAccess | undefined): ExecutorAccess | undefined {
  if (access === undefined) return;

  return {
    request: <Result>(...args: Parameters<Legacy.ExecutorAccess["request"]>) => Effect.tryPromise({ try: () => access.request<Result>(...args), catch: requestFailure }),
    opencode: access.opencode,
    linkOpenCode: slug => Effect.tryPromise({ try: () => access.linkOpenCode(slug), catch: failure }),
  };
}

function updateExcluded(inputs: Legacy.ExclusionUpdate) {
  return (change: { add?: readonly string[]; remove?: readonly string[] }) => attempt(() => inputs.updateExcluded(change));
}

function setupContext(ctx: PlainSetupContext): SetupContext<Settings> {
  return {
    settings: ctx.settings,
    registry: handle => attempt(() => ctx.registry(handle)),
    add: (handle, value) => Effect.sync(() => ctx.add(handle, value)),
    providers: {
      selected: name => ctx.providers.selected(name),
      require: (name, what) => attempt(() => ctx.providers.require(name, what)),
    },
  };
}

function integrationContext(ctx: Pick<PlainSetupContext, "settings" | "add">): IntegrationContext<Settings> {
  return { settings: ctx.settings, add: (handle, value) => Effect.sync(() => ctx.add(handle, value)) };
}

/** What a definition declares as its settings: its struct, or what stands for a value that isn't one. */
function declaredSettings(settings: SettingsSchema | undefined) {
  if (settings === undefined) return undefined;

  return Schema.isSchema(settings) && settings.fields instanceof Object ? new EffectSettings(settings) : new MalformedSettings("must be a Schema.Struct from effect");
}

/** The items a `fullSync` returned, each `run` returning a Promise; anything else is left for full sync to reject. */
function plainItems(items: unknown): unknown {
  if (!Array.isArray(items)) return items;

  return items.map((each: unknown) => {
    if (!(each instanceof Object) || !("run" in each)) return each;
    const { run } = each;

    return typeof run === "function" ? { ...each, run: (output: (line: string) => void) => runEffect(Reflect.apply(run, each, [output])) } : each;
  });
}

function plainCommand(command: Command<Settings>): unknown {
  if (!(command instanceof Object)) return command;
  const { result, run, ...rest } = command;

  const inputs = (plain: Legacy.CommandInputs) => ({
    office: plain.office, entries: plain.entries, settings: plain.settings, args: plain.args, executor: executor(plain.executor),
    replaceSetting: (path: readonly (string | number)[], value: string | number | boolean) => attempt(() => plain.replaceSetting(path, value)),
    updateExcluded: updateExcluded(plain),
  });

  return {
    ...rest,
    result: typeof result === "function" ? (plain: Legacy.CommandInputs) => runEffect(result.call(command, inputs(plain))) : result,
    run: typeof run === "function" ? (plain: Legacy.CommandInputs) => runEffect(run.call(command, inputs(plain))) : run,
  };
}

function plainCommands(commands: Definition<SettingsSchema>["commands"]): unknown {
  if (!(commands instanceof Object) || Array.isArray(commands)) return commands;

  return Object.fromEntries(Object.entries(commands).map(([name, command]) => [name, plainCommand(command)]));
}

/**
 * `definition` with the shape of a legacy one, for the definition parser and the call sites: its
 * settings as `EffectSettings`, and each function, a command's handler included, returning a
 * Promise. A field that isn't a function is passed on as it is, for the parser to reject.
 */
export function plainDefinition(definition: Definition<SettingsSchema>): object {
  const { settings, commands, setup, sync, fullSync, session, check, up, down, ...rest } = definition;
  const fn = <F>(value: F | undefined, wrap: (run: F) => unknown) => typeof value === "function" ? wrap(value) : value;

  return {
    ...rest,
    settings: declaredSettings(settings),
    commands: plainCommands(commands),
    setup: fn(setup, run => (ctx: PlainSetupContext) => runEffect(run.call(definition, setupContext(ctx)))),
    sync: fn(sync, run => (inputs: Legacy.SyncInputs) => runEffect(run.call(definition, {
      office: inputs.office, entries: inputs.entries, settings: inputs.settings,
      exclude: paths => attempt(() => inputs.exclude(paths)),
      updateExcluded: updateExcluded(inputs),
    }))),
    fullSync: fn(fullSync, run => async (inputs: FullSyncInputs) => plainItems(await runEffect(run.call(definition, inputs)))),
    session: fn(session, run => (inputs: PackageInputs) => runEffect(run.call(definition, inputs))),
    check: fn(check, run => (inputs: Legacy.CheckInputs) => runEffect(run.call(definition, { office: inputs.office, entries: inputs.entries, settings: inputs.settings, host: host(inputs.host), executor: executor(inputs.executor) }))),
    up: fn(up, run => (inputs: Legacy.UpInputs) => runEffect(run.call(definition, {
      office: inputs.office, entries: inputs.entries, settings: inputs.settings, host: host(inputs.host), executor: executor(inputs.executor),
      toolPostinstallFailed: inputs.toolPostinstallFailed, updateExcluded: updateExcluded(inputs),
    }))),
    down: fn(down, run => (inputs: Legacy.DownInputs) => runEffect(run.call(definition, { office: inputs.office, settings: inputs.settings, host: host(inputs.host) }))),
  };
}

/** An integration's `setup`, read once, as one returning a Promise. */
export function plainIntegrationSetup(integration: object, setup: (ctx: IntegrationContext<Settings>) => unknown) {
  return (ctx: Pick<PlainSetupContext, "settings" | "add">) => runEffect(Reflect.apply(setup, integration, [integrationContext(ctx)]));
}
