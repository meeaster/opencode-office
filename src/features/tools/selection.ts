// Selecting the desired release of each mise-managed tool the packages require, without installing.
//
// The office's `minimum_release_age` goes under [settings], and each tool whose consumers' strictest
// age differs gets its own `minimum_release_age` on its [tools] line, keyed by the backend-qualified
// name admission grouped it under. A consumer's age is its package entry's `minimum_release_age`
// in office.ts, else the office's. The planning mise.toml is in a throwaway folder with mise's
// config, data, state and cache folders beside it and no MISE_ variable of the caller's, so no
// global or project setting, tool or install of the machine reaches the plan. One
// `mise upgrade --bump --dry-run` there, with no tool arguments and no age flag (a flag would
// replace the per-tool ages), prints `Would install <tool>@<exact>` for every planned tool, since
// nothing is installed in that data folder. mise decides each release's age, including when its
// backend has no date; its warnings are passed on.
//
// The owner's exact pin in machine.mise.toml (admission accepts only one exact version) is that tool's
// hold: it stays out of the batch, since --bump rewrites exact pins too, and is recorded once mise
// lists that version among the tool's releases, at no age limit, as exact requests aren't
// age-filtered. Each selection must meet every applicable minimum; a selection never lowers what
// office.lock already records. office.lock records the exact version and policy: mise verifies the
// artifact natively when up installs it (src/features/tools/staging.ts). All tools are recorded in one
// edit of office.lock, or none. Nothing here installs a tool or changes the
// active mise config; installed paths are machine state (src/features/tools/applied.ts).
import { join } from "node:path";

import { Effect, FileSystem, Match, Result } from "effect";
import type { Types } from "effect";

import { bindTools, sharedBinding } from "../../runtime-policy.ts";
import type { ToolPackage } from "../../runtime-policy.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import type { ToolLock } from "../../lock-schema.ts";
import { ageHours } from "../../schema.ts";
import { editLock, lockFile, lockSections, readLockText } from "../../versions.ts";
import { machineFile } from "../../machine-file.ts";
import { compareToolVersions } from "./versions.ts";
import { admitTools, consumersOf, consumersThat } from "./admission.ts";
import type { Admission, Consumer, Demand } from "./admission.ts";
import { officeRegistry } from "./registry.ts";
import type { RegistryRead } from "./registry.ts";
import { Mise, miseWarnings } from "./mise/mise.ts";
import type { Isolation, PlannedTool, Program } from "./mise/mise.ts";

/**
 * What selecting needs: the mise command (the office's Socket Firewall, then the operation's one
 * mise, at the office's pin, by absolute path), mise's registry, and the folders of the runtimes an
 * isolated run of mise needs, such as node and pnpm for npm tools and Rust for cargo tools, as the host's own toolchain
 * resolves them (src/features/tools/host.ts).
 */
export type SelectionInputs = { mise: Program; registry?: RegistryRead; runtimes?: ReadonlyArray<string> };

/** What a step on the shared tools said, one line each, and what failed, each without its FAILED; with a failure, nothing changed. */
export type ToolOutcome = { lines: Array<string>; failures: Array<string> };

/** A selection's outcome; with a failure, office.lock is left as it was. */
export type Selection = ToolOutcome;

export type ToolSelection = Selection & { edit?: (previous: ToolLock) => ToolLock };

/** The lines of `outcome` as office prints them: what it said, then each failure after FAILED. */
export function outcomeLines({ lines, failures }: ToolOutcome): Array<string> {
  return [...lines, ...failures.map(failure => `FAILED ${failure}`)];
}

/** A tool the batch asks mise for, with its effective age. */
type Planned = { demand: Demand; age: string };

// A version with a prerelease part, such as 7.1.0-beta; build metadata after a + doesn't count.
const prerelease = /^v?\d+(?:\.\d+)*-/;

/** The consumers' strictest effective age: a package's own age in office.ts replaces the office's for that package only. */
export function effectiveAge(blanket: string, consumers: ReadonlyArray<Consumer>, overrides: ReadonlyMap<string, string>): string {
  const ages = consumers.map(consumer => overrides.get(consumer.package) ?? blanket);

  return ages.reduce((strictest, age) => (ageHours(age) > ageHours(strictest) ? age : strictest));
}

/** Each package entry's own release age in office.ts. */
export function packageAges(office: Pick<Office, "packages">): Map<string, string> {
  return new Map(office.packages.flatMap(entry => entry.minimumReleaseAge === undefined ? [] : [[entry.name, entry.minimumReleaseAge]]));
}

/** Whether office.lock's `locked` version no longer serves `demand`: missing, below its floor, or not the owner's `held` version. */
function unmetBy(locked: string | undefined, demand: Demand, held: string | undefined): boolean {
  if (locked === undefined) {
    return true;
  }

  return held === undefined ? (compareToolVersions(locked, demand.floor) ?? -1) < 0 : held !== locked;
}

/** The mise-managed demands whose release in `locked` (if any) no longer serves them. */
function unmetDemands(admission: Admission, locked: ToolLock): Array<Demand> {
  return admission.managed.filter(demand => unmetBy(locked.get(demand.name)?.version, demand, admission.holds.get(demand.name)?.version));
}

/** The mise-managed tools whose release office.lock records (if any) no longer serves them, each with that release. */
export const unmetTools = Effect.fn("selection.unmetTools")(function* (office: Office, packages: ReadonlyArray<ToolPackage>, registry: RegistryRead = officeRegistry(office)) {
  const admission = yield* admitTools(office, packages, registry);
  const read = lockSections(yield* readLockText(office.dir)).tools;

  if (!read.ok) {
    return yield* read.error;
  }
  if (admission.problems.length) {
    return yield* new OfficeError({ message: admission.problems.map(problem => problem.message).join("; ") });
  }

  return unmetDemands(admission, read.value).map((demand): { name: string; recorded?: string } => {
    const recorded = read.value.get(demand.name)?.version;

    return recorded === undefined ? { name: demand.name } : { name: demand.name, recorded };
  });
});

/** What a step of a selection found, or the failure that stops it. */
type Step<T> = { ok: true; value: T } | { ok: false; failure: string };

function stopped(failure: string) {
  return { ok: false, failure } satisfies Step<never>;
}

/** How a selection runs mise: the command, and the lines mise's warnings go to. */
type MiseRuns = { mise: Program; lines: Array<string> };

/** Each held tool's version, once mise lists it among the tool's releases at no age limit, as exact requests aren't age-filtered. */
const heldReleases = Effect.fnUntraced(function* (demands: ReadonlyArray<Demand>, holds: Admission["holds"], { mise, lines }: MiseRuns, isolation: Isolation) {
  const service = yield* Mise;
  const selected = new Map<string, string>();

  for (const demand of demands) {
    const hold = holds.get(demand.name);

    if (hold === undefined) {
      continue;
    }
    const listed = yield* service.listsRelease(mise, isolation, demand.name, hold.version).pipe(Effect.result);

    if (Result.isFailure(listed)) {
      lines.push(...miseWarnings(listed.failure.stderr));

      return stopped(`mise couldn't list the releases of tool ${demand.name} to check ${machineFile}'s ${hold.key} = ${hold.version} (exit ${listed.failure.status}): ${listed.failure.stderr.trim()}`);
    }

    lines.push(...listed.success.warnings);

    if (!listed.success.listed) {
      return stopped(`${machineFile} holds tool ${hold.key} at ${hold.version}, which isn't one of the releases mise lists for ${demand.name}; ${consumersThat(demand, "requires", "require")} it: pin one exact release there, or remove the entry`);
    }
    selected.set(demand.name, hold.version);
  }

  return { ok: true, value: selected } satisfies Step<Map<string, string>>;
});

/** Each planned tool's release from one `mise upgrade --bump --dry-run` of the planning mise.toml, each at or above its floor; a tool's own age only where it differs from the blanket one. */
const plannedReleases = Effect.fnUntraced(function* (planned: ReadonlyArray<Planned>, blanket: string, { mise, lines }: MiseRuns, isolation: Isolation) {
  const selected = new Map<string, string>();

  if (planned.length === 0) {
    return { ok: true, value: selected } satisfies Step<Map<string, string>>;
  }
  const tools = planned.map(({ demand, age }): PlannedTool => {
    const tool: Types.Mutable<PlannedTool> = { name: demand.name };

    // A package that needs a prerelease, such as tsrs's 7.1.0-beta.tsrsN, lets mise select one.
    if (prerelease.test(demand.floor)) {
      tool.prerelease = true;
    }

    if (ageHours(age) !== ageHours(blanket)) {
      tool.age = age;
    }

    return tool;
  });
  const result = yield* (yield* Mise).plan(mise, isolation, blanket, tools).pipe(Effect.result);

  if (Result.isFailure(result)) {
    const failure = result.failure;

    lines.push(...miseWarnings(failure.stderr));

    return stopped(Match.valueTags(failure, {
      MiseFailed: ({ status, stderr }) => `mise couldn't plan the tools' releases (exit ${status}): ${stderr.trim()}`,
      MiseUnreadable: ({ issues }) => issues.join("; "),
    }));
  }

  lines.push(...result.success.warnings);
  const installs = result.success.installs;

  for (const { demand } of planned) {
    // mise prints a tool of its core backend by its short name: core:bun as bun.
    const version = installs.get(demand.name) ?? (demand.name.startsWith("core:") ? installs.get(demand.name.slice("core:".length)) : undefined);

    if (version === undefined) {
      return stopped(`mise selected no release of tool ${demand.name}, which ${consumersThat(demand, "requires", "require")}`);
    }

    const order = compareToolVersions(version, demand.floor);

    if (order === undefined || order < 0) {
      return stopped(`mise selected tool ${demand.name} ${version}, ${order === undefined ? "which office can't order against" : "below"} the ${demand.floor} ${consumersThat(demand, "needs", "need")}`);
    }
    selected.set(demand.name, version);
  }

  return { ok: true, value: selected } satisfies Step<Map<string, string>>;
});

/** One tool's selection: the version to record, and the older one mise selected when office.lock's is kept instead. */
type Chosen = { demand: Demand; version: string };

/**
 * Plans one exact desired release for each mise-managed tool the packages require, keyed by
 * backend. Refuses, recording nothing, while admission
 * finds a problem. With `unmet`, it selects only the tools whose recorded release no longer serves
 * them (none, one below a raised minimum, or not the owner's hold), asks mise nothing when there
 * are none, and leaves every other entry as it is.
 */
export const planTools = Effect.fn("selection.planTools")(function* (office: Office, packages: ReadonlyArray<ToolPackage>, { mise, registry = officeRegistry(office), runtimes = [], unmet = false }: SelectionInputs & { unmet?: boolean }) {
  const lines: Array<string> = [];
  const failed = (line: string): ToolSelection => ({ lines, failures: [`${line}; ${lockFile} is left as it was`] });
  const admission = yield* admitTools(office, packages, registry);

  if (admission.problems.length) {
    return { lines: [], failures: [...admission.problems.map(problem => problem.message), `the packages' tools don't pass admission; ${lockFile} is left as it was`] } satisfies ToolSelection;
  }

  const read = lockSections(yield* readLockText(office.dir)).tools;

  if (!read.ok) {
    return failed(read.error.message);
  }
  const demands = (unmet ? unmetDemands(admission, read.value) : admission.managed).toSorted((a, b) => a.name.localeCompare(b.name));

  if (demands.length === 0 && unmet) {
    return { lines, failures: [] } satisfies ToolSelection;
  }
  const blanket = office.tools.minimumReleaseAge;
  const overrides = packageAges(office);
  const planned: Array<Planned> = demands.flatMap(demand => admission.holds.has(demand.name) ? [] : [{ demand, age: effectiveAge(blanket, demand.consumers, overrides) }]);
  const runs: MiseRuns = { mise, lines };
  const fs = yield* FileSystem.FileSystem;

  return yield* Effect.scoped(Effect.gen(function* () {
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "office-tool-plan-" });
    const plan = join(root, "plan");
    const releases = join(root, "releases");

    yield* fs.makeDirectory(plan);
    yield* fs.makeDirectory(releases);
    const held = yield* heldReleases(demands, admission.holds, runs, { root, dir: releases, trusted: plan, runtimes });

    if (!held.ok) {
      return failed(held.failure);
    }
    const batch = yield* plannedReleases(planned, blanket, runs, { root, dir: plan, trusted: plan, runtimes });

    if (!batch.ok) {
      return failed(batch.failure);
    }

    const chosen = demands.map((demand): Chosen => {
      const version = held.value.get(demand.name) ?? batch.value.get(demand.name) ?? demand.floor;

      return { demand, version };
    });

    const edit = (previous: ToolLock): ToolLock => {
      const tools: ToolLock = new Map(unmet ? previous : []);

      for (const { demand, version } of chosen) {
        const before = previous.get(demand.name);
        const hold = admission.holds.get(demand.name);

        if (hold === undefined && before !== undefined && (compareToolVersions(before.version, version) ?? 0) > 0) {
          lines.push(`kept tool ${demand.name} at ${before.version} in ${lockFile}: mise selected the older ${version}`);
          tools.set(demand.name, before);
          continue;
        }

        if (hold !== undefined) {
          lines.push(`${machineFile} holds tool ${hold.key} at ${hold.version}`);
        }

        if (before?.version !== version) {
          lines.push(`${lockFile}: selected tool ${demand.name} ${version}${before === undefined ? "" : ` (was ${before.version})`} for ${consumersOf(demand)}`);
        }
        tools.set(demand.name, { version });
      }

      for (const backend of previous.keys()) {
        if (!unmet && !tools.has(backend)) {
          lines.push(`${lockFile}: removed tool ${backend}, which no package requires here any more`);
        }
      }

      return bindTools(tools, sharedBinding(office, packages));
    };

    return { lines, failures: [], edit } satisfies ToolSelection;
  }));
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

/** Plans the tools' releases (`planTools`) and records them in office.lock in one edit. */
export const selectTools = Effect.fn("selection.selectTools")(function* (office: Office, packages: ReadonlyArray<ToolPackage>, inputs: SelectionInputs & { unmet?: boolean }) {
  const { lines, failures, edit } = yield* planTools(office, packages, inputs);

  if (edit) {
    yield* editLock(office.dir, sections => { sections.tools = edit(sections.tools); });
  }

  return { lines, failures } satisfies Selection;
});
