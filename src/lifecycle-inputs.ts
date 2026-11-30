// What the kernel gives a package's lifecycle functions and commands besides its settings and
// registries: the office as the SDK describes it, and the host helpers scoped to the package; and
// how it reads what `sync`, `up` and `down` return.
import { Effect, Result, Schema, Stream } from "effect";

import { type Host, type OfficeInfo, PackageError, type PackageServices } from "../sdk/index.ts";
import type { Called, PlainSyncInputs, PlainUpInputs } from "./loader/sources/manifest-schema.ts";
import { executorAccess } from "./features/executor/executor.ts";
import { updateExcludedOrThrow } from "./exclude-plumbing.ts";
import type { Gathered } from "./gather.ts";
import { type Office, OfficeError } from "./office.ts";
import { hostTimers } from "./features/systemd/timers.ts";
import { officeCommand } from "./tool.ts";

/** The office's mode as packages see it: managed host is the host with office managing the server. */
function officeMode(office: Pick<Office, "opencode">): OfficeInfo["mode"] {
  return office.opencode.managed === undefined ? "host" : "managed-host";
}

/** The office a package's function gets: a fresh object each call, so one package can't change another's. */
export function officeInfo(office: Pick<Office, "dir" | "name" | "opencode">): OfficeInfo {
  return { dir: office.dir, name: office.name, mode: officeMode(office), launcher: officeCommand() };
}

/**
 * The host helpers of package `name`; for `check`, which only reports, `set` and `clear` fail. Each
 * runs with the services and environment of the caller that built them, not the package's.
 */
export const packageHost = Effect.fn("lifecycleInputs.packageHost")(function* (office: Office, name: string, { readOnly = false } = {}) {
  const services = yield* Effect.context<PackageServices>();
  const timers = hostTimers(office, name);
  const own = <A>(effect: Effect.Effect<A, OfficeError, PackageServices>) => effect.pipe(Effect.mapError(error => new PackageError({ message: error.message })), Effect.provide(services));
  const status = () => own(timers.status());

  if (readOnly) {
    const refuse = () => Effect.fail(new PackageError({ message: `package ${name}: check only reports; it can't change host timers` }));

    return { timers: { set: refuse, clear: refuse, status } } satisfies Host;
  }

  return { timers: { set: wanted => own(timers.set(wanted)), clear: () => own(timers.clear()), status } } satisfies Host;
});

/** What `sync`, `up` and `down` may return: lines, or nothing. */
const isReturnedLines = Schema.is(Schema.UndefinedOr(Schema.Array(Schema.String)));

/** A package function's lines, each under the package's name, or the problem naming the package. */
export type PackageLines = { ok: true; lines: string[] } | { ok: false; problem: string };

type Phase = "sync" | "up" | "down";

function failed(name: string, phase: Phase, error: unknown): PackageLines {
  return { ok: false, problem: `package ${name}: its ${phase} failed: ${error instanceof Error ? error.message : String(error)}` };
}

/**
 * Calls package `name`'s `phase` function: its lines, each under the package's name, or the
 * problem naming the package when it threw or returned something other than lines.
 */
export const packageLines = Effect.fn("lifecycleInputs.packageLines")(function* (name: string, phase: Phase, call: () => Called | undefined) {
  // Building the function's inputs is part of calling it, so a throw there is its failure too.
  const returned = yield* Effect.result(Effect.suspend(() => call() ?? Effect.void).pipe(Effect.catchDefect(defect => Effect.fail(defect))));

  if (Result.isFailure(returned)) return failed(name, phase, returned.failure);

  if (!isReturnedLines(returned.success)) return { ok: false, problem: `package ${name}: its ${phase} returned something other than a list of lines` } satisfies PackageLines;

  return { ok: true, lines: (returned.success ?? []).map(line => `package ${name}: ${line}`) } satisfies PackageLines;
});

type HookRun = ({ phase: "sync" } & Pick<PlainSyncInputs, "exclude" | "updateExcluded">) | ({ phase: "up"; starting: (name: string) => void } & Pick<PlainUpInputs, "toolPostinstallFailed">);

type HookPackage = Pick<Gathered, "packages">["packages"][number];

const runHook = Effect.fnUntraced(function* (office: Office, gathered: Pick<Gathered, "entries" | "packages">, run: HookRun, { entry: { name }, manifest, settings }: HookPackage) {
  const inputs = () => ({ office: officeInfo(office), entries: gathered.entries, settings: structuredClone(settings) });

  if (run.phase === "sync") return yield* packageLines(name, run.phase, () => manifest.sync?.({ ...inputs(), exclude: run.exclude, updateExcluded: run.updateExcluded }));

  yield* Effect.sync(() => run.starting(name));
  // Reading the access was part of calling the package's up, so a failure is its problem too.
  const executor = yield* Effect.result(executorAccess(office).pipe(Effect.catchDefect(defect => Effect.fail(defect))));

  if (Result.isFailure(executor)) return failed(name, run.phase, executor.failure);

  const host = yield* packageHost(office, name);

  return yield* packageLines(name, run.phase, () => manifest.up?.({ ...inputs(), host, executor: executor.success, toolPostinstallFailed: run.toolPostinstallFailed, updateExcluded: change => updateExcludedOrThrow(office, change) }));
});

/** Each package's `sync` or `up`, in load order, one at a time as the stream is pulled: a consumer that fails on a problem stops the rest. */
export function runPackageHooks(office: Office, gathered: Pick<Gathered, "entries" | "packages">, run: HookRun): Stream.Stream<PackageLines, never, PackageServices> {
  return Stream.fromIterable(gathered.packages.filter(({ manifest }) => manifest[run.phase] !== undefined)).pipe(Stream.mapEffect(item => runHook(office, gathered, run, item)));
}
