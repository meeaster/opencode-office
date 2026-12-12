// Bringing the office's shared tools on this machine to what is desired, without ever switching
// a tool that isn't ready. Desired is office.lock's release for a mise-managed tool and the
// provider's version setting for a provided one; applied is the machine's record
// (src/features/tools/applied.ts).
//
// - A tool with nothing applied, or applied without an executable a consumer now names, is
//   installed. A tool applied at another version is left as it is unless the run upgrades: it is
//   then pending, and the run says so. A tool no package requires any more leaves PATH; the highest
//   version ever applied of every tool stays recorded, so it is never installed below that again.
// - Before anything is staged, the run refuses when a desired release is missing from office.lock,
//   below a consumer's minimum, not the owner's hold, or older than
//   the highest version applied; when a provided release isn't on its provider's list, has no
//   publication time that parses and isn't in the future, or is younger than the strictest age of
//   its provider and consumers; and when its destination holds something office didn't stage there.
//   That age applies to a provider's explicit version too: unlike mise's exact requests, a
//   provider's list is the only publication metadata there is. `checkTools` makes the same checks
//   before up starts any service, leaving to up's selection what it will record first.
// - An applied tool that stays active must still be what activation measured
//   (`@office/tools/applied`): a missing or changed executable is refused by name, with the
//   identity activation recorded; office neither replaces it nor lets another copy stand in.
// - Every change is staged and checked first; when any staging fails, nothing is activated. Then
//   every change is activated at once, in one switch of the applied generation.
import { Clock, Effect, Option, Result, Schema } from "effect";
import type { FileSystem } from "effect";
import type { ChildProcessSpawner } from "effect/process";

import type { Provision } from "../../../packages/tools/handles.ts";
import type { GatheredPackage } from "../../gather.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { decode, openDecodeOptions } from "../../parse.ts";
import { ageHours } from "../../schema.ts";
import { lockFile, lockSections, readLockText } from "../../versions.ts";
import { machineFile } from "../mise-integration/delivery.ts";
import { compareToolVersions } from "./versions.ts";
import { admitTools, consumersThat } from "./admission.ts";
import type { Demand } from "./admission.ts";
import { driftMessage, driftOf } from "../../../packages/tools/applied.ts";
import { activate, readApplied, toolsState } from "./applied.ts";
import type { Applied, AppliedTool } from "./applied.ts";
import type { Mise } from "./mise/mise.ts";
import { officeRegistry } from "./registry.ts";
import type { RegistryRead } from "./registry.ts";
import { effectiveAge, packageAges } from "./selection.ts";
import type { ToolOutcome } from "./selection.ts";
import { providedDestination, stageManaged, stageProvided } from "./staging.ts";
import type { Staged, StagingInputs } from "./staging.ts";

/** What checking the shared tools needs: whether the run upgrades, and mise's registry. */
export type CheckInputs = { upgrade: boolean; registry?: RegistryRead };

/** What applying needs: staging's inputs and checking's. */
export type ApplyInputs = StagingInputs & CheckInputs;

/** What applying said, one line each, and what failed; with a failure, nothing was activated. */
export type Application = ToolOutcome;

const ReleaseList = Schema.Array(Schema.Struct({ version: Schema.String, published: Schema.optionalKey(Schema.String), digests: Schema.Record(Schema.String, Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/, { message: "must be sha256:<hex>" }))) }));

/** A release as a provider's list gives it, before its publication time is checked. */
type ListedRelease = (typeof ReleaseList.Type)[number];

/** The release list `provision`'s provider gives, checked; fails with what went wrong, its provider's own failure included. Publication time is checked for the version installed. */
const providerReleases = Effect.fn("apply.providerReleases")(function* (provision: Provision) {
  const { releases } = provision;
  const listed = yield* Effect.tryPromise({ try: async () => releases(), catch: error => new OfficeError({ message: error instanceof Error ? error.message : String(error) }) });
  const read = decode(ReleaseList, listed, openDecodeOptions);

  if (Result.isFailure(read)) {
    return yield* new OfficeError({ message: `tool ${provision.name}: its provider's release list isn't valid: ${read.failure.join("; ")}` });
  }

  return read.success;
});

/** What checking and staging a target need from the platform. */
type Needs = FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner | Mise;

/** A tool this run brings to its desired release: the names its consumers require it by, its executables, what refuses it before anything stages, and how it stages. */
type Target = { tool: string; version: string; names: Array<string>; bin: ReadonlyArray<string>; check: Effect.Effect<string | undefined, OfficeError, Needs>; stage: (staging: StagingInputs) => Effect.Effect<Staged, OfficeError, Needs> };

/** What a run would do before staging: lines to say, refusals, what it stages, and the applied tools it keeps, as consumers now name them. */
type Plan = { lines: Array<string>; refused: Array<string>; targets: Array<Target>; kept: Map<string, AppliedTool>; applied: Applied };

// A publication time with a date, a time and a zone, as ISO 8601 writes one.
const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

// How far ahead of this machine's clock a publication time may be before it isn't believed.
const clockSkew = 5 * 60_000;

/** Why the provider's `version` of `tool` can't be installed at `age` at `now`, or undefined when it can. */
function releaseRefusal(tool: string, version: string, releases: ReadonlyArray<{ version: string; published?: string }>, age: string, now: number): string | undefined {
  const release = releases.find(item => item.version === version);

  if (release === undefined) {
    return `tool ${tool} ${version} isn't among the releases its provider lists`;
  }

  if (release.published === undefined) {
    return `tool ${tool} ${version}: its provider's release list states no publication time, so its age can't be checked`;
  }
  const published = isoTime.test(release.published) ? Date.parse(release.published) : Number.NaN;

  if (!Number.isFinite(published)) {
    return `tool ${tool} ${version}: its provider's publication time ${JSON.stringify(release.published)} isn't an ISO 8601 time with a zone`;
  }

  if (published > now + clockSkew) {
    return `tool ${tool} ${version}: its provider's publication time ${release.published} is in the future, so it isn't trusted`;
  }
  const eligible = published + ageHours(age) * 3_600_000;

  if (eligible > now) {
    return `tool ${tool} ${version} was published ${release.published}, younger than the ${age} its packages wait; it is eligible from ${new Date(eligible).toISOString()}`;
  }

  return undefined;
}

/** The applied executables of `tool` that `bin` names, and only those. */
function exposing(tool: AppliedTool, names: ReadonlyArray<string>, bin: ReadonlyArray<string>): AppliedTool {
  return { ...tool, names: [...names], bin: Object.fromEntries(Object.entries(tool.bin).filter(([name]) => bin.includes(name))) };
}

/** The names a demand's consumers require it by, sorted and once each. */
function namesOf(demand: Demand | undefined, own: ReadonlyArray<string> = []): Array<string> {
  return [...new Set([...own, ...(demand?.consumers.map(consumer => consumer.name) ?? [])])].toSorted();
}

/**
 * What applying would do, checked without staging anything. With `selecting`, a mise-managed tool
 * whose office.lock release no longer serves it is left to the selection up runs first.
 */
const planTools = Effect.fnUntraced(function* (office: Office, packages: ReadonlyArray<GatheredPackage>, inputs: CheckInputs, selecting: boolean) {
  const admission = yield* admitTools(office, packages, inputs.registry ?? officeRegistry(office));

  if (admission.problems.length) {
    return { lines: [], failures: [...admission.problems.map(problem => problem.message), "the packages' tools don't pass admission; no tool was installed or switched"] } satisfies Application;
  }

  const locked = lockSections(yield* readLockText(office.dir)).tools;

  if (!locked.ok) {
    return { lines: [], failures: [locked.error.message] } satisfies Application;
  }
  const applied = yield* readApplied(office);
  const ages = packageAges(office);
  const plan: Plan = { lines: [], refused: [], targets: [], kept: new Map(), applied };

  const consider = Effect.fnUntraced(function* (target: Target) {
    const { tool, version, names, bin } = target;
    const active = applied.tools.get(tool);
    const highest = applied.highest.get(tool);

    const keep = Effect.fnUntraced(function* (kept: AppliedTool) {
      for (const [name, executable] of Object.entries(kept.bin)) {
        const drift = yield* driftOf(toolsState(office), name, executable).pipe(Effect.mapError(error => new OfficeError({ message: error.message })));

        if (Option.isSome(drift)) {
          plan.refused.push(driftMessage(tool, kept.version, drift.value, toolsState(office)));
        }
      }

      plan.kept.set(tool, kept);
    });

    if (active?.version === version && bin.every(name => name in active.bin)) {
      yield* keep(exposing(active, names, bin));

      return;
    }

    if (active !== undefined && active.version !== version && !inputs.upgrade) {
      plan.lines.push(`tool ${tool} ${active.version} stays active; ${version} is desired: office up --upgrade switches to it`);
      yield* keep(exposing(active, names, bin));

      return;
    }

    if (highest !== undefined && (compareToolVersions(version, highest) ?? -1) < 0) {
      plan.refused.push(`refused tool ${tool} ${version}: it is older than ${highest}, the highest version applied here, and a tool is never downgraded`);

      return;
    }

    plan.targets.push(target);
  });

  for (const item of packages) {
    for (const provision of item.claims.provided) {
      const version = item.settings[provision.versionSetting];

      // Admission accepted only an exact version here.
      if (typeof version !== "string") {
        continue;
      }
      const demand = admission.demands.get(provision.name);
      // The provider's own entry and every consumer's: the strictest age applies.
      const owners = [{ package: item.entry.name, name: provision.name, minimum: version }, ...(demand?.consumers ?? [])];
      const age = effectiveAge(office.tools.minimumReleaseAge, owners, ages);
      let releases: ReadonlyArray<ListedRelease> = [];
      const release = () => ({ tool: provision.name, version, bin: provision.bin, folder: item.dir, task: provision.install.task, releases });

      yield* consider({
        tool: provision.name, version, names: namesOf(demand, [provision.name]), bin: provision.bin,
        stage: staging => stageProvided(office, release(), staging),
        check: Effect.gen(function* () {
          const listed = yield* Effect.result(providerReleases(provision));

          if (Result.isFailure(listed)) {
            return listed.failure.message;
          }
          releases = listed.success;

          return releaseRefusal(provision.name, version, releases, age, yield* Clock.currentTimeMillis) ?? (yield* providedDestination(office, release()));
        }),
      });
    }
  }

  for (const demand of admission.managed.toSorted((a, b) => a.name.localeCompare(b.name))) {
    const entry = locked.value.get(demand.name);
    const hold = admission.holds.get(demand.name);

    const unmet = entry === undefined ? `${lockFile} has no release of tool ${demand.name}, which ${consumersThat(demand, "requires", "require")}; run office bump`
      : (compareToolVersions(entry.version, demand.floor) ?? -1) < 0 ? `${lockFile} records tool ${demand.name} ${entry.version}, below the ${demand.floor} ${consumersThat(demand, "needs", "need")}; run office bump`
        : hold !== undefined && hold.version !== entry.version ? `${machineFile} holds tool ${hold.key} at ${hold.version}, but ${lockFile} records ${entry.version}; run office bump` : undefined;

    if (unmet !== undefined || entry === undefined) {
      if (!selecting && unmet !== undefined) {
        plan.refused.push(unmet);
      }

      continue;
    }

    yield* consider({
      tool: demand.name, version: entry.version, names: namesOf(demand), bin: demand.bin,
      check: Effect.succeed(undefined),
      stage: staging => stageManaged(office, { tool: demand.name, version: entry.version, bin: demand.bin, age: effectiveAge(office.tools.minimumReleaseAge, demand.consumers, ages) }, staging),
    });
  }

  for (const target of plan.targets) {
    const refusal = yield* target.check;

    if (refusal !== undefined) {
      plan.refused.push(refusal);
    }
  }

  return plan;
});

/**
 * Up's checks of the shared tools before it starts any service: everything applying refuses that
 * this machine's files and the providers' lists already show. Installs, switches and asks mise nothing.
 */
export const checkTools = Effect.fn("apply.checkTools")(function* (office: Office, packages: ReadonlyArray<GatheredPackage>, inputs: CheckInputs) {
  const plan = yield* planTools(office, packages, inputs, true);

  if ("failures" in plan) {
    return plan;
  }

  return (plan.refused.length ? { lines: [], failures: [...plan.refused, "no tool was installed or switched"] } : { lines: [], failures: [] }) satisfies Application;
});

/** Whether up would stage anything for `packages`, by the same checks; a refusal counts, since up would report it. Asks mise nothing. */
export const stagingNeeded = Effect.fn("apply.stagingNeeded")(function* (office: Office, packages: ReadonlyArray<GatheredPackage>, inputs: CheckInputs) {
  const plan = yield* planTools(office, packages, inputs, true);

  return "failures" in plan || plan.refused.length > 0 || plan.targets.length > 0;
});

const sortedByKey = <T>(map: ReadonlyMap<string, T>) => Object.fromEntries([...map].toSorted(([a], [b]) => a.localeCompare(b)));

function recordText(applied: Applied): string {
  return JSON.stringify({ tools: sortedByKey(applied.tools), highest: sortedByKey(applied.highest) });
}

/** Applies the desired shared tools of `packages`; see the module comment. */
export const applyTools = Effect.fn("apply.applyTools")(function* (office: Office, packages: ReadonlyArray<GatheredPackage>, inputs: ApplyInputs) {
  const plan = yield* planTools(office, packages, inputs, false);

  if ("failures" in plan) {
    return plan;
  }
  const { lines, refused, targets, kept, applied } = plan;

  if (refused.length) {
    return { lines, failures: [...refused, "no tool was installed or switched"] } satisfies Application;
  }

  const staged = new Map<string, Staged & { names: Array<string> }>();

  for (const target of targets) {
    const result = yield* Effect.result(target.stage(inputs));

    if (Result.isFailure(result)) {
      return { lines, failures: [result.failure.message, staged.size === 0 ? "nothing was staged or switched" : `staged ${[...staged.keys()].join(", ")}, but no tool was switched`] } satisfies Application;
    }
    staged.set(target.tool, { ...result.success, names: target.names });
  }

  const next: Applied = { tools: new Map(kept), highest: new Map(applied.highest) };

  for (const [tool, { version, identity, bin, names }] of staged) {
    const before = applied.tools.get(tool);
    const highest = applied.highest.get(tool);

    next.tools.set(tool, { version, identity, names, bin });

    if (highest === undefined || (compareToolVersions(version, highest) ?? 0) > 0) {
      next.highest.set(tool, version);
    }
    lines.push(`${before === undefined ? "installed" : before.version === version ? "added executables of" : "switched"} tool ${tool} ${version}${before === undefined || before.version === version ? "" : ` (was ${before.version})`}: ${identity}`);
  }

  for (const tool of applied.tools.keys()) {
    if (!next.tools.has(tool)) {
      lines.push(`tool ${tool} left PATH: no package requires it here any more`);
    }
  }

  if (recordText(next) !== recordText(applied)) {
    yield* activate(office, next);
  }

  return { lines, failures: [] } satisfies Application;
});
