// Registry handles and shared types imported from @office/core/sdk.
//
// Definitions share the installed project’s core and Effect peers.
import type { Effect, FileSystem, Path, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { PackageError } from "./package-error.ts";
export { PackageError };

/** The platform services every function a package gives office may use; office provides them. */
export type PackageServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner;

/** A registry's schema: the decoded `Type` is the entry type. */
export type EntrySchema = Schema.Codec<object, unknown>;

/**
 * A registry declaration: its id (the owning package's name, or that name and a kebab-case suffix)
 * and the schema of its entries. Gathering decodes each entry with the schema, rejecting a key it
 * doesn't declare and applying its defaults, and freezes the result. A rule across fields is a
 * check on the struct (`.check(Schema.makeFilter(...))`); a field holding a function is
 * `Schema.declare((value): value is Render => typeof value === "function")`.
 */
export type RegistryDefinition<S extends EntrySchema> = {
  readonly id: string;
  readonly schema: S;
  /** What makes an entry unique: two entries with one key fail the run. Without it, equal entries are accepted. */
  key?(entry: S["Type"]): string;
  /** Where keys must be unique: across the registry (the default), or within each adding package's own entries. */
  readonly keyScope?: "office" | "package";
  /**
   * Whether an entry in it needs the office's host environment on this machine, as a package's
   * `host` field does. Registering the registry alone needs nothing; an entry added to it does.
   */
  readonly hostEnvironment?: boolean;
};

/** A handle's `add`: the Effect of its context's `add`, which adds the entry once it runs. */
export type AddTo<Value> = (ctx: AddContext, value: Value) => Effect.Effect<void>;

/** A registry declaration with its generated `add`. */
export type Registry<S extends EntrySchema> = RegistryDefinition<S> & { add: AddTo<S["Encoded"]> };

/** The part of a setup context a registry's `add` needs. */
export type AddContext = {
  /** Adds an entry, the schema's encoded side, to a registry. Gathering decodes and freezes the value. */
  add<S extends EntrySchema>(registry: { readonly id: string; readonly schema: S }, value: NoInfer<S["Encoded"]>): Effect.Effect<void>;
};

/** The office a command or lifecycle function runs in. */
export type OfficeInfo = {
  /** The office's folder, absolute. */
  readonly dir: string;
  /** Its name in office.nix. */
  readonly name: string;
  /** The command that runs office here: the executable, or a checkout's bin/office. For a script or a process a package starts. */
  readonly launcher: string;
  /** The commit identity the office configuration sets, for a process the office runs unattended; absent when it sets none. */
  readonly git?: { readonly name?: string; readonly email?: string };
};

/** Makes registry handles. */
export const Registry = {
  /** A registry handle, for the owner to register in `setup` and for any package to add to. */
  define<S extends EntrySchema>(definition: RegistryDefinition<S>): Registry<S> {
    return { ...definition, add: (ctx, value) => ctx.add(definition, value) };
  },
};
