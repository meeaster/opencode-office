// What other packages import: `tools.require` for a tool mise installs by its own backends, and
// `tools.provide` for one a package installs itself. Each gives a handle that names the tool; the
// office resolves one exact release per tool, which every handle of that tool shares.
import { Effect, Predicate, Schema } from "effect";
import { type AddContext, Registry, type RegistryRef } from "@office/sdk";

const ToolName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.:@/-]+$/));
const ExactVersion = Schema.String.check(Schema.isPattern(/^v?\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.-]+)?$/));
const Executables = Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/))).check(Schema.isMinLength(1), Schema.isUnique());

const Requirement = Schema.Struct({
  name: ToolName,
  minimum: ExactVersion,
  bin: Executables,
  postinstall: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^(?:[A-Za-z0-9_][\w.-]*\/)*[A-Za-z0-9_][\w.-]*\.(?:sh|ts)$/))),
});

/**
 * A tool a package needs: a mise registry short name such as `bun`, or a backend-qualified name
 * such as `npm:@fission-ai/openspec`, at least `minimum`, the exact version the package was tested
 * with. `bin` names each executable it exposes.
 */
export type Requirement = typeof Requirement.Type;

/**
 * One release a provider lists: its exact version, when it was published (ISO 8601 with a time zone,
 * such as 2026-11-20T08:00:00Z), and the SHA-256 (`sha256:<hex>`) of each executable it stages.
 */
export type Release = { version: string; published: string; digests: Readonly<Record<string, string>> };

/** A provider's trusted list of its releases, which the office checks a staged version against. */
export type Releases = () => readonly Release[] | Promise<readonly Release[]>;

/** A package's own native mise task, as `mise.task` from `@office/mise-integration` names it. */
export type TaskBinding = { task: string };

const ProvisionFields = Schema.Struct({
  name: ToolName,
  versionSetting: Schema.String.check(Schema.isMinLength(1)),
  install: Schema.Struct({ task: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9:_-]*$/)) }),
  releases: Schema.Unknown,
  bin: Executables,
});

/**
 * A tool a package installs itself: its exact version is the package's setting `versionSetting`,
 * `install` is the package's own mise task that stages that version, and `releases` lists its releases.
 */
export type Provision = Omit<typeof ProvisionFields.Type, "releases"> & { readonly releases: Releases };

const Provision = ProvisionFields.pipe(Schema.refine((entry): entry is Provision => Predicate.isFunction(entry.releases), { message: "releases must be a function" }));

/**
 * What `tools.require` and `tools.provide` give: the tool, before or after any install, with the
 * minimum a requirement needs. A script or plugin resolves it to the applied executable with
 * `resolveTool` from `@office/tools/applied`.
 */
export type ToolHandle = { readonly name: string; readonly bin: readonly string[]; readonly minimum?: string };

const requirements = Registry.define({ id: "tools.requirements", schema: Requirement, key: entry => entry.name, keyScope: "package" });

const providers = Registry.define({ id: "tools.providers", schema: Provision, key: entry => entry.name });

function handle(name: string, bin: readonly string[], minimum?: string): ToolHandle {
  return Object.freeze(minimum === undefined ? { name, bin: Object.freeze([...bin]) } : { name, bin: Object.freeze([...bin]), minimum });
}

/** What a package's `setup` passes to `tools.require`; `bin` is one executable or a list. */
export type RequireOptions = { name: string; minimum: string; bin: string | string[]; postinstall?: string };

/** What a package's `setup` passes to `tools.provide`. */
export type ProvideOptions = { name: string; versionSetting: string; install: TaskBinding; releases: Releases; bin: string | string[] };

/** A legacy package's context, which records an entry at once. */
type RecordingContext<Input> = { add(registry: RegistryRef<Input>, value: Input): void };

/** Either kind of context: an Effect package's `add` returns the Effect that adds the entry. */
type EitherContext<Input> = { add(registry: RegistryRef<Input>, value: Input): Effect.Effect<void> | void };

/** A provision as `tools.provide` adds it: its `releases` a function, as a legacy context's entries must type it. */
type ProvisionInput = Omit<typeof Provision.Encoded, "releases"> & { readonly releases: Releases };

/** `tool` once `added` has run, for an Effect package's context; `tool` itself after a legacy one recorded the entry. */
function giving(added: Effect.Effect<void> | void, tool: ToolHandle): Effect.Effect<ToolHandle> | ToolHandle {
  return Effect.isEffect(added) ? Effect.as(added, tool) : tool;
}

/**
 * Declares a tool mise installs through its own backend; no package registers releases or an
 * installer for it. In an Effect package's `setup`, `yield*` it: it adds the requirement and
 * succeeds with the handle. A legacy package's call records it at once and returns the handle.
 */
function requireTool(ctx: AddContext, options: RequireOptions): Effect.Effect<ToolHandle>;
function requireTool(ctx: RecordingContext<typeof Requirement.Encoded>, options: RequireOptions): ToolHandle;
function requireTool(ctx: EitherContext<typeof Requirement.Encoded>, options: RequireOptions): Effect.Effect<ToolHandle> | ToolHandle {
  const bin = [...new Set([options.bin].flat())];

  return giving(ctx.add(requirements, { ...options, bin }), handle(options.name, bin, options.minimum));
}

/**
 * Declares the one custom installation of a tool, which this package's task stages at the version
 * its setting holds. In an Effect package's `setup`, `yield*` it, as `tools.require`.
 */
function provideTool(ctx: AddContext, options: ProvideOptions): Effect.Effect<ToolHandle>;
function provideTool(ctx: RecordingContext<ProvisionInput>, options: ProvideOptions): ToolHandle;
function provideTool(ctx: EitherContext<ProvisionInput>, { name, versionSetting, install, releases, bin: names }: ProvideOptions): Effect.Effect<ToolHandle> | ToolHandle {
  const bin = [...new Set([names].flat())];

  return giving(ctx.add(providers, { name, versionSetting, install: { task: install.task }, releases, bin }), handle(name, bin));
}

/** The tools registries, with `require` and `provide`, which a package calls from its `setup`. */
export const tools = { requirements, providers, require: requireTool, provide: provideTool };
