import { homedir } from "node:os";
import { relative, resolve } from "node:path";
import { Cause, Context, Effect, Predicate, Result, Schema } from "effect";
import type { Definition, SettingsSchema, SettingValue } from "./index.ts";
import { markedDefinition } from "./mark.ts";
import { PackageError } from "./package-error.ts";
import { Identity, Metadata, settings, snapshot, strict } from "./selection-data.ts";

export type OfficeIdentity = typeof Identity.Type;
export type PackageMetadata = typeof Metadata.Type;
type Arguments<I> = keyof I extends never ? [] : Record<never, never> extends I ? [input?: I] : [input: I];
type Program<A> = Effect.Effect<A, PackageError, Selection>;
export type Call<S extends SettingsSchema> = (...args: Arguments<S["Encoded"]>) => Program<Readonly<S["Type"]>>;

export interface SelectedPackage {
  readonly id: string;
  readonly metadata: PackageMetadata;
  readonly moduleURL: string;
  readonly definition: Definition<SettingsSchema>;
  readonly input: Readonly<Record<string, SettingValue>>;
  readonly settings: Readonly<Record<string, SettingValue>>;
  readonly site: string;
  readonly slot?: string;
}

export interface SelectedOffice {
  readonly identity: OfficeIdentity;
  readonly packages: ReadonlyArray<SelectedPackage>;
}

interface Project {
  readonly identity: OfficeIdentity;
  readonly program: Program<void>;
}

const projects = new WeakSet<object>();

function isProject(value: unknown): value is Project {
  return typeof value === "object" && value !== null && projects.has(value);
}

function define(identity: OfficeIdentity, program: Program<void>): Project {
  if (arguments.length !== 2 || !Effect.isEffect(program)) {
    throw new PackageError({ message: "Expected Office.define(identity, effect)" });
  }
  const decoded = Schema.decodeUnknownSync(Identity)(snapshot(identity, "office identity"), strict);
  const project = Object.freeze({ identity: Object.freeze(decoded), program });
  if (decoded.git) {
    Object.freeze(decoded.git);
  }
  projects.add(project);
  return project;
}

interface Ticket {
  readonly name: string;
  readonly site: string;
  readonly sdk: object;
}

// Only pending constructions cross SDK copies. Authority stays with the evaluator's service.
const windowKey = Symbol.for("@office/core/selection-tickets/v1");
const worker = globalThis as typeof globalThis & { [windowKey]?: Set<Ticket> };
const sdk = {};

interface Recorder {
  readonly slot?: string;
  readonly presetSite?: string;
  consume(ticket: Ticket): void;
  record(entry: SelectedPackage): void;
  poison(error: PackageError): void;
}

export class Selection extends Context.Service<Selection, Recorder>()("@office/core/Selection/v1") {}

export function withSlot<A>(slot: string, effect: Program<A>): Program<A> {
  return Effect.updateService(effect, Selection, service => ({ ...service, slot }));
}

function failure(where: string, cause: unknown) {
  return new PackageError({ message: `${where}: ${cause instanceof Error ? cause.message : String(cause)}` });
}

function guarded<Args extends Array<unknown>, A>(name: string, run: (service: Recorder, site: string, args: Args) => Program<A>): (...args: Args) => Program<A> {
  return (...args) => {
    const site = new Error().stack?.split("\n").slice(1).find(line => !line.includes("/sdk/selection.ts:"))?.trim() ?? name;
    const ticket = { name, site, sdk };
    worker[windowKey]?.add(ticket);
    const captured = Result.try({
      try: () => snapshot(args, name),
      catch: cause => failure(site, cause),
    });

    return Effect.flatMap(Selection, service => Effect.try({
      try: () => {
        service.consume(ticket);
        if (Result.isFailure(captured)) {
          throw captured.failure;
        }
        return run(service, site, captured.success);
      },
      catch: cause => failure(`${name} ${site}`, cause),
    }).pipe(
      Effect.flatten,
      Effect.tapCause(cause => Effect.sync(() => service.poison(failure(name, Cause.squash(cause))))),
    ));
  };
}

/** Give a reusable selection helper the same forgotten-yield check as a package. */
function preset<Args extends Array<unknown>, A>(name: string, body: (...args: Args) => Program<A>): (...args: Args) => Program<A> {
  return guarded(name, (service, site, args) => Effect.provideService(body(...args), Selection, {
    ...service, slot: service.slot ?? name, presetSite: service.presetSite ?? site,
  }));
}

export const Office = { define, preset };

const declarations = new WeakMap<object, { moduleURL: string; metadata: PackageMetadata; select(input: SelectedPackage["input"]): Program<unknown> }>();

function exportedDeclaration(moduleURL: string, exports: unknown) {
  const values: Array<unknown> = typeof exports === "object" && exports !== null ? Object.values(exports) : [];
  const declaration = values.length === 1 && typeof values[0] === "function" ? declarations.get(values[0]) : undefined;
  return declaration?.moduleURL === moduleURL ? declaration : undefined;
}

export function matchesDeclaration(item: SelectedPackage, exports: unknown) {
  return exportedDeclaration(item.moduleURL, exports)?.metadata === item.metadata;
}

/** Replay only a declaration made by this SDK in the recorded module, never an arbitrary exported function. */
export function replayDeclaration(moduleURL: string, exports: unknown, input: SelectedPackage["input"]): Program<unknown> {
  const declaration = exportedDeclaration(moduleURL, exports);
  if (!declaration) {
    return Effect.fail(new PackageError({ message: `${moduleURL}: expected one Package.declare from this SDK and module` }));
  }
  return declaration.select(input);
}

export function declarePackage<S extends SettingsSchema>(moduleURL: string, metadata: PackageMetadata, definition: Definition<S>): Call<S>;
export function declarePackage(moduleURL: string, metadata: PackageMetadata, definition: Definition<SettingsSchema>) {
  if (arguments.length !== 3 || !markedDefinition(definition)) {
    throw new PackageError({ message: "Package.declare requires a Package.define from the same SDK" });
  }
  const url = new URL(moduleURL);
  if (url.protocol !== "file:" || url.hash || url.search) {
    throw new PackageError({ message: "Package.declare requires import.meta.url for a local module" });
  }
  const info = Schema.decodeUnknownSync(Metadata)(snapshot(metadata, "package metadata"), strict);
  if (info.requires) {
    Object.freeze(info.requires);
  }
  if (info.integrations) {
    Object.freeze(info.integrations);
  }
  Object.freeze(info);
  const call = guarded(info.id, (service, site, args: Array<unknown>) => {
    const schema = definition.settings;
    if (schema !== undefined && (!Schema.isSchema(schema) || !Predicate.isObjectKeyword(schema.fields))) {
      throw new Error("settings must be a Schema.Struct from effect");
    }
    const acceptsInput = schema && Object.keys(schema.fields).length > 0;
    if (args.length > (acceptsInput ? 1 : 0)) {
      throw new Error(acceptsInput ? "expected at most one settings argument" : "takes no arguments");
    }
    const input = settings(args.length ? args[0] : {}, info.id);
    const decoded = schema ? Schema.decodeUnknownSync(schema)(input, strict) : {};
    const result = settings(decoded, `${info.id} decoded settings`);
    const entry = {
      id: info.id, metadata: info, moduleURL, definition, input, settings: result, site: service.presetSite ?? site,
    };
    service.record(Object.freeze(service.slot === undefined ? entry : { ...entry, slot: service.slot }));
    return Effect.succeed(result);
  });
  declarations.set(call, {
    moduleURL,
    metadata: info,
    select: input => Object.keys(input).length ? call(input) : call(),
  });
  return call;
}

function describe(entry: SelectedPackage) {
  return `${entry.slot ?? "direct call"} ${entry.site} (${entry.moduleURL})`;
}

/** Open before importing office.ts. Each desired worker evaluates one owner module once. */
export async function loadSelection(load: () => Promise<{ default: unknown }>, officeDir = process.cwd()): Promise<SelectedOffice> {
  if (worker[windowKey]) {
    throw new PackageError({ message: "An office selection is already running in this worker" });
  }
  const pending = new Set<Ticket>();
  const entries = new Map<string, SelectedPackage>();
  let problem: PackageError | undefined;
  const recorder: Recorder = {
    consume(ticket) {
      if (ticket.sdk !== sdk) {
        throw new Error("foreign SDK: use the evaluator's @office/core");
      }
      if (worker[windowKey] !== pending || !pending.delete(ticket)) {
        throw new Error("selection call replayed or created outside this evaluation");
      }
    },
    record(entry) {
      const previous = entries.get(entry.id);
      if (previous) {
        throw new Error(`duplicate selection of ${entry.id}: ${describe(previous)} and ${describe(entry)}`);
      }
      entries.set(entry.id, entry);
    },
    poison(error) {
      problem ??= error;
    },
  };

  worker[windowKey] = pending;
  try {
    const { default: project } = await load();
    if (!isProject(project)) {
      throw new PackageError({ message: "office.ts must default export Office.define from this SDK" });
    }
    const { identity, program } = project;
    if (identity.state !== undefined) {
      const path = identity.state.replace(/^~(?=\/|$)/, () => homedir());
      const target = relative(officeDir, resolve(officeDir, path));
      if (target !== ".." && !target.startsWith("../")) {
        throw new PackageError({ message: "state must be outside the office directory" });
      }
    }
    await Effect.runPromise(Effect.provideService(program, Selection, recorder));
    if (problem) {
      throw problem;
    }
    if (pending.size) {
      const calls = [...pending].map(ticket => `${ticket.name} ${ticket.site}`).join(", ");
      throw new PackageError({ message: `Unyielded selection: ${calls}. Use yield* or branch before calling.` });
    }
    return Object.freeze({ identity, packages: Object.freeze([...entries.values()]) });
  } finally {
    delete worker[windowKey];
  }
}
