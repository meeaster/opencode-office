// What other packages import: `systemd.userUnits.add`, which a package's `setup` calls to contribute
// a native systemd user unit. The unit's own text is authoritative for ExecStart, restart policy and
// dependencies: the package either ships the file or renders it once the office's and machine's facts
// are known, at `office up`, never during setup.
import { Registry } from "@office/sdk";
import type { AddContext, OfficeInfo } from "@office/sdk/legacy";

/** A tool a unit runs: the handle `tools.require` or `tools.provide` returned, described by its shape. */
export type UnitTool = { readonly name: string; readonly bin: readonly string[]; readonly minimum?: string };

/** What a rendered unit and its readiness probe can know about this office and machine. */
export type UnitFacts = {
  readonly office: OfficeInfo;
  /** The package's folder, as the office delivered it. */
  readonly dir: string;
  /**
   * The `Environment=` and `ExecStart=` lines that run a script from the package's folder, with
   * the office launcher and the verified machine environment.
   */
  launch(script: string): string;
  /** A stable path to an executable of a tool in `restartWhenChanged`, which keeps naming the activated release. */
  executable(tool: UnitTool, bin?: string): string;
};

/** Whether a started unit serves: its main process and the facts it was rendered with. */
export type Ready = (probe: { readonly pid: number; readonly facts: UnitFacts }) => boolean | Promise<boolean>;

type Source = { file: string; render?: never } | { render: (facts: UnitFacts) => string; file?: never };

/**
 * What a package's `setup` passes to `systemd.userUnits.add`. The unit is installed as
 * `office-<office>-pkg-<package>.<id>.service`. `restartWhenChanged` names the tools and package
 * files the running process depends on: a change to any of them restarts it without rewriting the
 * unit. `ready` decides when a started unit serves; until it returns true the unit isn't ready.
 */
export type UserUnitOptions = Source & { id: string; restartWhenChanged?: UnitTool | string | readonly (UnitTool | string)[]; ready?: Ready };

/** A tool a unit depends on, as registered. */
export type UnitToolClaim = { name: string; bin: string[]; minimum?: string };

/** A unit as registered, with its source, restart inputs and optional probe. */
export type UserUnit = { id: string; file?: string; render?: (facts: UnitFacts) => string; tools: UnitToolClaim[]; files: string[]; ready?: Ready };

const packageFile = { type: "string", pattern: /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/.source };

const registry = Registry.legacy<UserUnit>({
  id: "systemd.user-units",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["id", "tools", "files"],
    properties: {
      id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,47}$" },
      file: packageFile,
      render: {},
      ready: {},
      files: { type: "array", items: packageFile },
      tools: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name", "bin"],
          properties: {
            name: { type: "string" },
            bin: { type: "array", minItems: 1, items: { type: "string" } },
            minimum: { type: "string" },
          },
        },
      },
    },
  },
  check({ file, render, ready }) {
    if ((file === undefined) === (render === undefined)) throw new Error("file or render: give exactly one");

    if (render !== undefined && typeof render !== "function") throw new Error("render must be a function");

    if (ready !== undefined && typeof ready !== "function") throw new Error("ready must be a function");
  },
  key: entry => entry.id,
  keyScope: "package",
});

/** Declares native units from a package's `setup`. */
export const systemd = {
  userUnits: {
    ...registry,
    /** Declares one native user unit of the calling package. */
    add(ctx: AddContext, { id, restartWhenChanged, file, render, ready }: UserUnitOptions): void {
      const dependencies = restartWhenChanged === undefined ? [] : [restartWhenChanged].flat();
      const tools: UnitToolClaim[] = [];
      const files: string[] = [];

      for (const item of dependencies) {
        if (typeof item === "string") files.push(item);
        else tools.push(item.minimum === undefined ? { name: item.name, bin: [...item.bin] } : { name: item.name, bin: [...item.bin], minimum: item.minimum });
      }

      const entry: UserUnit = { id, tools, files };

      if (file !== undefined) entry.file = file;

      if (render !== undefined) entry.render = render;

      if (ready !== undefined) entry.ready = ready;
      registry.add(ctx, entry);
    },
  },
};
