// What the kernel gives a package's lifecycle functions and commands besides its settings and
// registries: the office as the SDK describes it, and the host helpers scoped to the package; and
// how it reads what the hooks return.
import { Effect, Result, Schema, Stream } from "effect";

import { PackageError } from "../sdk/index.ts";
import type { ExclusionUpdate, Host, OfficeInfo, PackageServices, SyncInputs, UpInputs } from "../sdk/index.ts";
import type { Called } from "./loader/sources/manifest-schema.ts";
import { updateExcluded } from "./exclude-plumbing.ts";
import type { Gathered } from "./gather.ts";
import { decode } from "./parse.ts";
import type { Reporter } from "./report/index.ts";
import type { Completed } from "./typed-publication/record.ts";
import { machineData, OfficeError } from "./office.ts";
import type { Office } from "./office.ts";
import { hostTimers } from "./features/systemd/timers.ts";
import type { UserSystemd } from "./features/systemd/user-systemd.ts";
import { officeCommand } from "./tool.ts";
import { hostMachine } from "./features/machine/host-machine.ts";

export { hostMachine };

/** The office a package's function gets: a fresh object each call, so one package can't change another's. */
export function officeInfo(office: Pick<Office, "dir" | "name"> & Partial<Pick<Office, "git">>): OfficeInfo {
  const info: OfficeInfo = { dir: office.dir, name: office.name, launcher: officeCommand() };
  const git = office.git;

  if (git?.name === undefined && git?.email === undefined) {
    return info;
  }

  return { ...info, git: { ...(git.name !== undefined && { name: git.name }), ...(git.email !== undefined && { email: git.email }) } };
}

/**
 * The host helpers of package `name`; for `check`, which only reports, `set` and `clear` fail. Each
 * runs with the services and environment of the caller that built them, not the package's.
 */
export const packageHost = Effect.fn("lifecycleInputs.packageHost")(function* (office: Office, name: string, { readOnly = false } = {}) {
  const services = yield* Effect.context<PackageServices | UserSystemd>();
  const timers = hostTimers(office, name);
  const own = <A>(effect: Effect.Effect<A, OfficeError, PackageServices | UserSystemd>) => effect.pipe(Effect.mapError(error => new PackageError({ message: error.message })), Effect.provide(services));
  const status = () => own(timers.status());

  if (readOnly) {
    const refuse = () => Effect.fail(new PackageError({ message: `package ${name}: check only reports; it can't change host timers` }));

    return { timers: { set: refuse, clear: refuse, status } } satisfies Host;
  }

  return { timers: { set: wanted => own(timers.set(wanted)), clear: () => own(timers.clear()), status } } satisfies Host;
});

/**
 * `updateExcluded` as a package's function gets it: a change to the office's exclude block, failing
 * with the package's error, run with the services of the caller that built it.
 */
export const exclusionUpdate = Effect.fn("lifecycleInputs.exclusionUpdate")(function* (office: Office) {
  const services = yield* Effect.context<PackageServices>();
  const update: ExclusionUpdate["updateExcluded"] = change => updateExcluded(office, change).pipe(Effect.mapError(error => new PackageError({ message: error.message })), Effect.provide(services));

  return update;
});

/** What `sync`, `up` and `down` may return: lines, or nothing. */
const isReturnedLines = Schema.is(Schema.UndefinedOr(Schema.Array(Schema.String)));

/** A package function's lines, each under the package's name, or the problem naming the package. */
export type PackageLines = { ok: true; lines: Array<string> } | { ok: false; problem: string };

type Phase = "publish" | "sync" | "up" | "down";

function failed(name: string, phase: Phase | "onboard", error: unknown) {
  return { ok: false, problem: `package ${name}: its ${phase} failed: ${error instanceof Error ? error.message : String(error)}` } satisfies PackageLines;
}

/**
 * Calls package `name`'s `phase` function: its lines, each under the package's name, or the
 * problem naming the package when it threw or returned something other than lines.
 */
export const packageLines = Effect.fn("lifecycleInputs.packageLines")(function* (name: string, phase: Phase, call: () => Called | undefined) {
  // Building the function's inputs is part of calling it, so a throw there is its failure too.
  const returned = yield* Effect.result(Effect.suspend(() => call() ?? Effect.void).pipe(Effect.catchDefect(defect => Effect.fail(defect))));

  if (Result.isFailure(returned)) {
    return failed(name, phase, returned.failure);
  }

  if (!isReturnedLines(returned.success)) {
    return { ok: false, problem: `package ${name}: its ${phase} returned something other than a list of lines` } satisfies PackageLines;
  }

  return { ok: true, lines: (returned.success ?? []).map(line => `package ${name}: ${line}`) } satisfies PackageLines;
});

type SyncRun = ({ phase: "sync" } | { phase: "publish"; prepared: ReadonlyMap<string, (inputs: SyncInputs) => Called> }) & Pick<SyncInputs, "exclude">;

type UpRun = { phase: "up"; starting: (name: string) => Effect.Effect<void> } & Pick<UpInputs, "toolPostinstallFailed" | "upgrade" | "compose">;

type HookRun = SyncRun | UpRun;

type HookPackage = Pick<Gathered, "packages">["packages"][number];

const runHook = Effect.fnUntraced(function* (office: Office, gathered: Pick<Gathered, "entries" | "packages">, run: HookRun, { entry: { name }, manifest, settings }: HookPackage) {
  const inputs = () => ({ office: officeInfo(office), entries: gathered.entries, settings: structuredClone(settings), machineData: machineData(office, name) });

  const updateExcluded = yield* exclusionUpdate(office);

  if (run.phase !== "up") {
    const hook = run.phase === "sync" ? manifest.sync : run.prepared.get(name);
    return yield* packageLines(name, run.phase, () => hook?.({ ...inputs(), exclude: run.exclude, updateExcluded }));
  }

  yield* run.starting(name);
  const host = yield* packageHost(office, name);
  const machine = yield* Effect.result(hostMachine(office));

  if (Result.isFailure(machine)) {
    return failed(name, run.phase, machine.failure);
  }

  return yield* packageLines(name, run.phase, () => manifest.up?.({ ...inputs(), host, machine: machine.success, compose: run.compose, upgrade: run.upgrade, toolPostinstallFailed: run.toolPostinstallFailed, updateExcluded }));
});

/**
 * Each package's `sync` or `up`, in load order, one at a time as the stream is pulled: a consumer
 * that fails on a problem stops the rest.
 */
export function runPackageHooks(office: Office, gathered: Pick<Gathered, "entries" | "packages">, run: SyncRun): Stream.Stream<PackageLines, never, PackageServices>;
export function runPackageHooks(office: Office, gathered: Pick<Gathered, "entries" | "packages">, run: UpRun): Stream.Stream<PackageLines, never, PackageServices | UserSystemd>;
export function runPackageHooks(office: Office, gathered: Pick<Gathered, "entries" | "packages">, run: HookRun): Stream.Stream<PackageLines, never, PackageServices | UserSystemd> {
  return Stream.fromIterable(gathered.packages.filter(({ entry, manifest }) => run.phase === "publish" ? run.prepared.has(entry.name) : manifest[run.phase] !== undefined)).pipe(Stream.mapEffect(item => runHook(office, gathered, run, item)));
}

export function dependencies(packages: Completed["packages"]) {
  return new Map(packages.map(item => [item.id, [...item.requires, ...item.active.map(edge => edge.provider)]]));
}

/** `packages` providers first where their declarations allow; visit each package only once even in a cycle. */
export function loadingOrder<T>(packages: ReadonlyArray<T>, declared: ReadonlyMap<string, ReadonlyArray<string>>, name: (item: T) => string): Array<T> {
  const byName = new Map(packages.map(item => [name(item), item]));
  const ordered: Array<T> = [];
  const seen = new Set<string>();

  const visit = (item: T) => {
    if (seen.has(name(item))) {
      return;
    }
    seen.add(name(item));

    for (const dependency of declared.get(name(item)) ?? []) {
      const provider = byName.get(dependency);

      if (provider) {
        visit(provider);
      }
    }

    ordered.push(item);
  };

  for (const item of packages) {
    visit(item);
  }

  return ordered;
}

const OnboardResult = Schema.UndefinedOr(Schema.Struct({ nextSteps: Schema.optionalKey(Schema.Array(Schema.String)) }));

/** Setup uses the applied dependency graph, including providers of active integrations. */
export const onboardPackages = Effect.fn("lifecycleInputs.onboardPackages")(function* (office: Office, gathered: Gathered, bindings: Completed["packages"], reporter: Reporter) {
  const steps: Array<string> = [];
  for (const { entry: { name }, manifest: { onboard }, settings } of loadingOrder(gathered.packages, dependencies(bindings), item => item.entry.name)) {
    if (!onboard) {
      continue;
    }

    const progress = (text: string) => reporter.active?.detail(`package ${name}: ${text}`) ?? Effect.void;
    yield* progress("onboarding");
    const returned = yield* Effect.result(Effect.gen(function* () {
      return yield* onboard({
        office: officeInfo(office), machineData: machineData(office, name), entries: gathered.entries,
        settings: structuredClone(settings), interactive: reporter.interactive, progress,
        ask: question => reporter.interactive ? reporter.ask(question) : Effect.fail(new PackageError({ message: `${question.message}: cannot prompt during non-interactive setup; rerun office setup interactively` })),
      });
    }).pipe(Effect.catchDefect(defect => Effect.fail(defect))));

    if (Result.isFailure(returned)) {
      return yield* new OfficeError({ message: failed(name, "onboard", returned.failure).problem });
    }
    const result = decode(OnboardResult, returned.success);
    if (Result.isFailure(result)) {
      return yield* new OfficeError({ message: `package ${name}: its onboard must return nothing or an object with optional nextSteps (a list of strings)` });
    }
    steps.push(...result.success?.nextSteps ?? []);
  }
  return steps;
});
