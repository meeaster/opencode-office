// mise in memory, for tests of what office does with what mise answers. Provide `layer` inside
// `run(...)`; `calls` lists each operation asked, with its arguments, in order. The world is read
// at each call, so a test can change it between runs. `answers` replace operations, to fail or to
// leave files as mise would; one neither answers succeeds doing nothing, or dies when it must answer.
import { Clock, Effect, Layer } from "effect";

import { Mise, MiseFailed } from "../../src/features/tools/mise/mise.ts";
import type { BootstrapResource, Isolation, MiseOperations, OutdatedRow, Program } from "../../src/features/tools/mise/mise.ts";
import { ageMs } from "../../src/features/tools/releases.ts";
import { defaultPins } from "../../src/versions.ts";
import { officeRegistry, templateRegistry } from "./test-package.ts";

/** A release mise lists for a tool, and when it was published. */
export type FakeRelease = { version: string; published: string };

export type FakeMiseWorld = {
  /** The host's mise, as `Mise.executable` finds it; none when undefined. */
  executable?: string;
  /** The version each mise reports, by path. */
  versions?: Record<string, string>;
  /** mise's registry: each short name or alias, with its backend. */
  registry?: Record<string, string>;
  /** The releases mise lists for each tool, any order. */
  releases?: Record<string, ReadonlyArray<FakeRelease>>;
  /** The host's installs: each tool's versions, with the path of each of their commands. */
  installed?: Record<string, Record<string, Record<string, string>>>;
  /** What `which` resolves each command to under the caller's config. */
  resolved?: Record<string, string>;
  /** The sysroot of the Rust toolchain mise gives the office's folder; none when undefined. */
  sysroot?: string;
  /** The warnings mise prints on selection runs (`listsRelease`, `plan`). */
  warnings?: ReadonlyArray<string>;
  /** What a bootstrap plan answers. */
  bootstrap?: { resources: ReadonlyArray<BootstrapResource>; unchanged: number };
};

/** The registry fixture offices read: the office package's tools, bun, and aws-cli by its aliases. */
export const fixtureRegistry: Record<string, string> = Object.fromEntries<string>([...officeRegistry.map(({ short, backends }) => [short, backends[0]] as const), ["bun", "core:bun"], ["aws-cli", "aqua:aws/aws-cli"], ["aws", "aqua:aws/aws-cli"], ["awscli", "aqua:aws/aws-cli"], ...templateRegistry.map(({ short, backends }) => [short, backends[0]] as const)]);

/** A world whose host mise is the file at `path` (it must exist: office reads its real path), reporting the version offices pin, with the fixture registry. */
export function pinnedWorld(path: string): FakeMiseWorld {
  return { executable: path, versions: { [path]: defaultPins.mise.version }, registry: fixtureRegistry };
}

/** An operation office asked, with its arguments. */
export type MiseCall = { operation: keyof MiseOperations; args: ReadonlyArray<unknown>; isolation?: Isolation };

/** A failure as mise reports it: `stderr`, exit `status`. */
export const miseFailure = (stderr: string, status = 1, stdout = "") => new MiseFailed({ status, stdout, stderr });

/** The isolation an isolated operation ran with. */
export function isolationOf(call: MiseCall): Isolation {
  if (call.isolation === undefined) {
    throw new Error(`mise ${call.operation} ran without an isolation`);
  }

  return call.isolation;
}

const missing = (operation: string) => Effect.die(new Error(`the fake mise has no answer for ${operation}`));

export function fakeMise(world: FakeMiseWorld = {}, answers: Partial<MiseOperations> = {}) {
  const calls: Array<MiseCall> = [];

  /** The newest of `tool`'s releases at least `age` old now. */
  const newest = (tool: string, age: string) => Effect.map(Clock.currentTimeMillis, now => (world.releases?.[tool] ?? [])
    .filter(release => Date.parse(release.published) <= now - ageMs(age))
    .toSorted((a, b) => Bun.semver.order(a.version, b.version))
    .at(-1)?.version);

  const defaults: MiseOperations = {
    executable: Effect.sync(() => world.executable),
    version: path => Effect.sync(() => world.versions?.[path]),
    registry: () => Effect.sync(() => new Map(Object.entries(world.registry ?? {}))),
    resolve: (_mise, _dir, command) => Effect.sync(() => world.resolved?.[command]),
    sysroot: () => Effect.sync(() => world.sysroot),
    installed: (_mise, tool) => Effect.sync(() => Object.keys(world.installed?.[tool] ?? {})),
    installedExecutable: (_mise, tool, version, command) => Effect.sync(() => world.installed?.[tool]?.[version]?.[command]),
    installHost: () => Effect.void,
    trust: () => Effect.void,
    installConfig: () => Effect.void,
    outdated: (_mise, _dir, pins, age) => Effect.gen(function* () {
      const rows: Record<string, OutdatedRow> = {};

      for (const pin of pins) {
        const at = pin.lastIndexOf("@");
        const [tool, version] = [pin.slice(0, at), pin.slice(at + 1)];
        const latest = yield* newest(tool, age);

        if (latest !== undefined) {
          rows[tool] = { requested: version, current: world.installed?.[tool]?.[version] === undefined ? null : version, latest };
        }
      }

      return { rows, unchecked: [] };
    }),
    latest: (_mise, _dir, spec, age = "0d") => Effect.gen(function* () {
      const at = spec.lastIndexOf("@");

      if (at > 0) {
        return world.releases?.[spec.slice(0, at)]?.some(release => release.version === spec.slice(at + 1)) ? spec.slice(at + 1) : yield* miseFailure(`mise ERROR no version of ${spec}`);
      }

      return (yield* newest(spec, age)) ?? (yield* miseFailure(`mise ERROR no release of ${spec}`));
    }),
    install: () => Effect.void,
    lock: () => Effect.void,
    listsRelease: (_program, _isolation, tool, version) => Effect.sync(() => ({ listed: world.releases?.[tool]?.some(release => release.version === version) ?? false, warnings: world.warnings ?? [] })),
    plan: (_program, _isolation, age, tools) => Effect.gen(function* () {
      const installs = new Map<string, string>();

      for (const tool of tools) {
        const version = yield* newest(tool.name, tool.age ?? age);

        if (version !== undefined) {
          installs.set(tool.name, version);
        }
      }

      return { installs, warnings: world.warnings ?? [] };
    }),
    installExact: () => Effect.void,
    where: () => missing("where"),
    toolExecutable: () => missing("toolExecutable"),
    taskSource: () => missing("taskSource"),
    runTask: () => Effect.void,
    bootstrapPlan: () => Effect.suspend(() => world.bootstrap === undefined ? missing("bootstrapPlan") : Effect.succeed(world.bootstrap)),
    bootstrap: () => Effect.void,
  };

  const operations: MiseOperations = { ...defaults, ...answers };

  const recorded = <A extends ReadonlyArray<unknown>, B, E>(operation: keyof MiseOperations, answer: (...args: A) => Effect.Effect<B, E>) => (...args: A) => Effect.suspend(() => {
    calls.push({ operation, args });

    return answer(...args);
  });

  const isolated = <A extends readonly [Program, Isolation, ...Array<unknown>], B, E>(operation: keyof MiseOperations, answer: (...args: A) => Effect.Effect<B, E>) => (...args: A) => Effect.suspend(() => {
    calls.push({ operation, args, isolation: args[1] });

    return answer(...args);
  });

  const service: MiseOperations = {
    executable: Effect.suspend(() => {
      calls.push({ operation: "executable", args: [] });

      return operations.executable;
    }),
    version: recorded("version", operations.version),
    registry: recorded("registry", operations.registry),
    resolve: recorded("resolve", operations.resolve),
    sysroot: recorded("sysroot", operations.sysroot),
    installed: recorded("installed", operations.installed),
    installedExecutable: recorded("installedExecutable", operations.installedExecutable),
    installHost: recorded("installHost", operations.installHost),
    trust: recorded("trust", operations.trust),
    installConfig: recorded("installConfig", operations.installConfig),
    outdated: recorded("outdated", operations.outdated),
    latest: recorded("latest", operations.latest),
    install: recorded("install", operations.install),
    lock: recorded("lock", operations.lock),
    listsRelease: isolated("listsRelease", operations.listsRelease),
    plan: isolated("plan", operations.plan),
    installExact: isolated("installExact", operations.installExact),
    where: isolated("where", operations.where),
    toolExecutable: isolated("toolExecutable", operations.toolExecutable),
    taskSource: isolated("taskSource", operations.taskSource),
    runTask: isolated("runTask", operations.runTask),
    bootstrapPlan: recorded("bootstrapPlan", operations.bootstrapPlan),
    bootstrap: recorded("bootstrap", operations.bootstrap),
  };

  return {
    layer: Layer.succeed(Mise, Mise.of(service)),
    calls,
    world,
    /** The calls of `operation`. */
    asked: (operation: keyof MiseOperations) => calls.filter(call => call.operation === operation),
    /** The calls that did more than find mise and read its version and registry. */
    work: () => calls.filter(call => !["executable", "version", "registry"].includes(call.operation)),
  };
}
