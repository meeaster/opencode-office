// What other packages import: `tools.require` for a tool mise installs by its own backends, and
// `tools.provide` for one a package installs itself. Each returns a handle that names the tool; the
// office resolves one exact release per tool, which every handle of that tool shares.
import { Registry } from "@office/sdk";
import type { AddContext } from "@office/sdk/legacy";

/**
 * A tool a package needs: a mise registry short name such as `bun`, or a backend-qualified name
 * such as `npm:@fission-ai/openspec`, at least `minimum`, the exact version the package was tested
 * with. `bin` names each executable it exposes. A `hostOnly` requirement applies only where OpenCode
 * runs on the host.
 */
export type Requirement = { name: string; minimum: string; bin: string[]; hostOnly?: boolean; postinstall?: string };

/**
 * One release a provider lists: its exact version, when it was published (ISO 8601 with a time zone,
 * such as 2026-11-20T08:00:00Z), and the SHA-256 (`sha256:<hex>`) of each executable it stages.
 */
export type Release = { version: string; published: string; digests: Readonly<Record<string, string>> };

/** A provider's trusted list of its releases, which the office checks a staged version against. */
export type Releases = () => readonly Release[] | Promise<readonly Release[]>;

/** A package's own native mise task, as `mise.task` from `@office/mise-integration` names it. */
export type TaskBinding = { task: string };

/**
 * A tool a package installs itself: its exact version is the package's setting `versionSetting`,
 * `install` is the package's own mise task that stages that version, and `releases` lists its releases.
 */
export type Provision = { name: string; versionSetting: string; install: TaskBinding; releases: Releases; bin: string[] };

/**
 * What `tools.require` and `tools.provide` return: the tool, before or after any install, with the
 * minimum a requirement needs. A script or plugin resolves it to the applied executable with
 * `resolveTool` from `@office/tools/applied`.
 */
export type ToolHandle = { readonly name: string; readonly bin: readonly string[]; readonly minimum?: string };

const toolName = { type: "string", pattern: /^[A-Za-z0-9_.:@/-]+$/.source };
const exactVersion = { type: "string", pattern: /^v?\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.-]+)?$/.source };

const executables = {
  type: "array",
  minItems: 1,
  uniqueItems: true,
  items: { type: "string", pattern: /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.source },
};

const requirements = Registry.legacy<Requirement>({
  id: "tools.requirements",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["name", "minimum", "bin"],
    properties: {
      name: toolName,
      minimum: exactVersion,
      bin: executables,
      hostOnly: { type: "boolean" },
      postinstall: { type: "string", pattern: /^(?:[A-Za-z0-9_][\w.-]*\/)*[A-Za-z0-9_][\w.-]*\.(?:sh|ts)$/.source },
    },
  },
  key: entry => entry.name,
  keyScope: "package",
});

const providers = Registry.legacy<Provision>({
  id: "tools.providers",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["name", "versionSetting", "install", "releases", "bin"],
    properties: {
      name: toolName,
      versionSetting: { type: "string", minLength: 1 },
      install: {
        type: "object",
        additionalProperties: false,
        required: ["task"],
        properties: { task: { type: "string", pattern: "^[a-z][a-z0-9:_-]*$" } },
      },
      releases: {},
      bin: executables,
    },
  },
  check({ releases }) {
    if (typeof releases !== "function") throw new Error("releases must be a function");
  },
  key: entry => entry.name,
});

function handle(name: string, bin: readonly string[], minimum?: string): ToolHandle {
  return Object.freeze(minimum === undefined ? { name, bin: Object.freeze([...bin]) } : { name, bin: Object.freeze([...bin]), minimum });
}

/** What a package's `setup` passes to `tools.require`; `bin` is one executable or a list. */
export type RequireOptions = { name: string; minimum: string; bin: string | string[]; hostOnly?: boolean; postinstall?: string };

/** What a package's `setup` passes to `tools.provide`. */
export type ProvideOptions = { name: string; versionSetting: string; install: TaskBinding; releases: Releases; bin: string | string[] };

/** The tools registries, with `require` and `provide`, which a package calls from its `setup`. */
export const tools = {
  requirements,
  providers,
  /** Declares a tool mise installs through its own backend; no package registers releases or an installer for it. */
  require(ctx: AddContext, options: RequireOptions): ToolHandle {
    const bin = [...new Set([options.bin].flat())];

    requirements.add(ctx, { ...options, bin });

    return handle(options.name, bin, options.minimum);
  },
  /** Declares the one custom installation of a tool, which this package's task stages at the version its setting holds. */
  provide(ctx: AddContext, { name, versionSetting, install, releases, bin: names }: ProvideOptions): ToolHandle {
    const bin = [...new Set([names].flat())];

    providers.add(ctx, { name, versionSetting, install: { task: install.task }, releases, bin });

    return handle(name, bin);
  },
};
