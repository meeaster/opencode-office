// A package's package.json: its name and description, where its definition is, which office
// packages it depends on and what it shares. Office reads it here, once, for sync, the command path and the dependency check.
// Bun enforces `exports` when another package imports this one; office passes it through.
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import { Effect, FileSystem, Predicate, Result, Schema } from "effect";
import type { PlatformError } from "effect";
import { decode, parseJson } from "../../parse.ts";
import { looseStruct, recordOf } from "../../schema.ts";

export const scope = "@office/";

export type PackageJson = {
  /** What the package is for, when it says. */
  description?: string;
  /** The definition's path inside the package, normalized (`office.ts`, `src/definition.ts`). */
  definition: string;
  /** The office packages it declares, by name without the scope. */
  dependencies: Array<string>;
  /** Each optional provider it integrates with, by name without the scope, and the module, inside the package, that office loads only while the integration is active. */
  integrations: ReadonlyMap<string, string>;
  /** The module, inside the package, declaring the repositories it reads and pushes to (`office.access`), which setup runs before any package set exists. */
  access?: string;
  exports: unknown;
};

const dependencyMessage = "must be an @office/<name> string";

const Dependency = Schema.String.annotate({ message: dependencyMessage }).check(Schema.isPattern(/^@office\/[a-z0-9][a-z0-9-]*$/, { message: dependencyMessage }));

/** Text that isn't empty; `message` is what anything else reads. */
function filled(message: string) {
  return Schema.String.annotate({ message }).check(Schema.isMinLength(1, { message }));
}

const definitionMessage = "must give the definition's path inside the package";

const integrationsMessage = "must map @office/<name> strings to module paths";

const schema = looseStruct({
  name: Schema.String.annotate({ message: "must be a string" }),
  description: Schema.optionalKey(Schema.String.annotate({ message: "must be a string" })),
  exports: Schema.optionalKey(Schema.Unknown),
  office: looseStruct({
    definition: Schema.String.annotate({ message: definitionMessage }).pipe(Schema.annotateKey({ messageMissingKey: definitionMessage })),
    dependencies: Schema.optionalKey(Schema.Array(Dependency).annotate({ message: "must be a list of @office/<name> strings" })),
    integrations: Schema.optionalKey(recordOf(Dependency, filled("must map @office/<name> to a module path"), integrationsMessage)),
    access: Schema.optionalKey(filled("must give the access declaration's path inside the package")),
  }).annotate({ message: definitionMessage }),
});

function outside(path: string) {
  return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
}

/** The name of the SDK every package can import as `@office/sdk`, which no package can have. */
export const sdkName = "sdk";

/**
 * `path`, normalized, when it names a file inside the package `dir`, followed through links, with
 * the real file it resolves to; else what is wrong, starting with `path`.
 */
const packageFile = Effect.fnUntraced(function* (dir: string, path: string) {
  const fs = yield* FileSystem.FileSystem;
  const normalized = normalize(path);
  const file = join(dir, normalized);

  if (outside(normalized)) {
    return { ok: false, problem: `${path} is outside the package` } satisfies PackageFile;
  }

  if ((yield* statIfAny(file))?.type !== "File") {
    return { ok: false, problem: `${path} is not a file in the package` } satisfies PackageFile;
  }
  const real = yield* fs.realPath(file);

  if (outside(relative(yield* fs.realPath(dir), real))) {
    return { ok: false, problem: `${path} links outside the package` } satisfies PackageFile;
  }

  return { ok: true, path: normalized, real } satisfies PackageFile;
});

type PackageFile = { ok: true; path: string; real: string } | { ok: false; problem: string };

/** Whether nothing is at `path`, as statSync without throwIfNoEntry reads it: missing, or under something that isn't a folder. */
function noEntry(error: PlatformError.PlatformError): boolean {
  const { cause } = error.reason;

  return Predicate.isTagged(error.reason, "NotFound") || (Predicate.hasProperty(cause, "code") && cause.code === "ENOTDIR");
}

/** What `path` is, following links; undefined when nothing is there. */
const statIfAny = (path: string) => FileSystem.FileSystem.use(fs => fs.stat(path)).pipe(Effect.catchIf(noEntry, () => Effect.succeed(undefined)));

/** Whether anything is at `path`, as existsSync answers: an error reading it reads as no. */
const exists = (path: string) => FileSystem.FileSystem.use(fs => fs.exists(path)).pipe(Effect.orElseSucceed(() => false));

// Decoded keeping a byte-order mark, as readFileSync's "utf8" did, which JSON.parse then refuses.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * The packages whose code this one's may import, given the names `selected`: what it declares in
 * office.dependencies, and each optional provider that is selected, whether or not its integration
 * is active. An unselected provider couples nothing. Updates, replacement checks and shutdown
 * follow these edges.
 */
export function importEdges(json: Pick<PackageJson, "dependencies" | "integrations">, selected: ReadonlySet<string>): Array<string> {
  return [...json.dependencies, ...[...json.integrations.keys()].filter(provider => selected.has(provider))];
}

/** What to add, for a package with no usable package.json. */
function packageJsonHint(name: string) {
  return `add a package.json with "name": "${scope}${name}", an optional "description" and "office": { "definition": "./office.ts" }`;
}

/**
 * What to do about a package with no package.json, by where it comes from: sync replaces a
 * built-in copy; a Git package's repository needs one; the office's own package gets one added.
 */
function missingHint(name: string, kind: "local" | "built-in" | "remote") {
  if (kind === "built-in") {
    return "the copy isn't this office executable's; run office sync";
  }

  if (kind === "remote") {
    return `its repository needs a package.json with "name": "${scope}${name}", an optional "description" and "office": { "definition": … }; then run office packages update`;
  }

  return packageJsonHint(name);
}

/**
 * Reads and checks the package.json of the package selected as `name`, whose folder is `dir` and
 * which comes from `kind`. Messages don't repeat the package's name; a filesystem error (such as a
 * link loop) is a problem naming the path, not an exception.
 */
export const readPackageJson = Effect.fn("manifest.readPackageJson")(function* (dir: string, name: string, kind: "local" | "built-in" | "remote" = "local") {
  return yield* readChecked(dir, name, kind).pipe(Effect.catchTag("PlatformError", (error): Effect.Effect<Result.Result<PackageJson, Array<string>>> => Effect.succeed(Result.fail([error.message]))));
});

const packageJsonFailure = (...errors: Array<string>): Result.Result<PackageJson, Array<string>> => Result.fail(errors);

const readChecked = Effect.fnUntraced(function* (dir: string, name: string, kind: "local" | "built-in" | "remote") {
  const fs = yield* FileSystem.FileSystem;
  const path = join(dir, "package.json");

  if (!(yield* exists(path))) {
    return packageJsonFailure(`no package.json; ${missingHint(name, kind)}`);
  }
  const text = yield* fs.readFile(path).pipe(Effect.map(bytes => utf8.decode(bytes)), Effect.result);

  if (Result.isFailure(text)) {
    return packageJsonFailure(`package.json: ${text.failure.message}`);
  }
  const document = parseJson(text.success);

  if (Result.isFailure(document)) {
    return packageJsonFailure(`package.json: ${document.failure}`);
  }
  const read = decode(schema, document.success);

  if (Result.isFailure(read)) {
    return packageJsonFailure(...read.failure.map(error => `package.json: ${error}`));
  }
  const { name: found, description, office, exports } = read.success;

  if (found !== `${scope}${name}`) {
    return packageJsonFailure(`package.json names ${found}; expected ${scope}${name}`);
  }
  const definition = yield* packageFile(dir, office.definition);

  if (!definition.ok) {
    return packageJsonFailure(`office.definition ${definition.problem}`);
  }
  const dependencies = (office.dependencies ?? []).map(entry => entry.slice(scope.length));
  const integrations = new Map<string, string>();
  // An integration module that is also the definition or another provider's would load while its own integration is off.
  const claimed = new Map([[definition.real, "office.definition"]]);

  for (const [provider, path] of Object.entries(office.integrations ?? {})) {
    const key = provider.slice(scope.length);
    const at = `office.integrations ${provider}`;

    if (key === sdkName) {
      return packageJsonFailure(`${at}: ${scope}${sdkName} is always available, so it is no optional provider; remove it`);
    }

    if (key === name) {
      return packageJsonFailure(`${at}: names the package itself; remove it`);
    }

    if (dependencies.includes(key)) {
      return packageJsonFailure(`${at}: is also in office.dependencies; a provider is either required or optional, so remove one`);
    }
    const module = yield* packageFile(dir, path);

    if (!module.ok) {
      return packageJsonFailure(`${at}: ${module.problem}`);
    }
    const owner = claimed.get(module.real);

    if (owner !== undefined) {
      return packageJsonFailure(`${at}: ${path} is the same file as ${owner}; give each integration a module of its own`);
    }
    claimed.set(module.real, `office.integrations ${provider}`);
    integrations.set(key, module.path);
  }

  const value: PackageJson = { definition: definition.path, dependencies, integrations, exports };

  if (description !== undefined) {
    value.description = description;
  }

  // Run on its own before the package set exists, so it can't be the definition or an integration module.
  if (office.access !== undefined) {
    const access = yield* packageFile(dir, office.access);

    if (!access.ok) {
      return packageJsonFailure(`office.access ${access.problem}`);
    }
    const owner = claimed.get(access.real);

    if (owner !== undefined) {
      return packageJsonFailure(`office.access: ${office.access} is the same file as ${owner}; give the access declaration a module of its own`);
    }
    value.access = access.path;
  }

  return Result.succeed(value) satisfies Result.Result<PackageJson, Array<string>>;
});
