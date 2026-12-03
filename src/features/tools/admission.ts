// Admission of `@office/tools` claims across every package, before anything is published or
// installed. Requirements are grouped by the tool they stand for: a short name, an alias and the
// backend-qualified name mise's registry gives them are one tool, with one floor (the highest
// applicable minimum), the union of the executables they name, and every consumer's age. A
// package's own provision of a tool is that tool by its literal name. One release per tool must
// satisfy every applicable minimum, one package at most provides a tool, no two tools expose the
// same executable, and an owner's entry for a required tool in machine.toml must be one exact
// version at or above every minimum: it is then that tool's hold. Gathering reports these problems,
// so sync refuses the candidate and up refuses to start, both naming who is involved.
import { join } from "node:path";
import { Effect, FileSystem, Result, Schema, SchemaGetter } from "effect";
import { Toml } from "effect/encoding";

import type { SettingValue } from "../../../sdk/index.ts";
import type { PackageProblem } from "../../loader/sources/selection.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { decode, openDecodeOptions } from "../../parse.ts";
import { machineFile, withoutTools } from "../mise-integration/delivery.ts";
import type { ProjectedPackage } from "../mise-integration/projection.ts";
import { compareToolVersions } from "./versions.ts";
import { canonicalTool, officeRegistry } from "./registry.ts";
import type { RegistryRead, ToolRegistry } from "./registry.ts";

/** A package that requires a tool, the name it requires it by, and the minimum it requires. */
export type Consumer = { package: string; name: string; minimum: string };

/** A tool the applicable requirements ask for, by its backend-qualified name: its floor, who asks, and every executable they name. */
export type Demand = { name: string; floor: string; consumers: Array<Consumer>; bin: Array<string> };

/** The owner's exact choice of a required tool in machine.toml, under the key it is written with. */
type Hold = { key: string; version: string };

type ToolProblem = PackageProblem & { named: true };

/**
 * What admission establishes: the demands by tool, those mise installs (`managed`: the ones no
 * package provides), the owner's holds by tool, and every problem.
 */
export type Admission = { demands: Map<string, Demand>; managed: Array<Demand>; holds: Map<string, Hold>; problems: Array<ToolProblem> };

/** A tool one package installs itself, at the exact version its setting holds. */
type Provided = { name: string; package: string; version: SettingValue | undefined; setting: string; bin: ReadonlyArray<string> };

// One exact version as mise writes one: no range, prefix (`prefix:`), `latest`, `lts` or ref.
const exactVersion = /^v?\d[0-9A-Za-z._+-]*$/;

function byName(packages: ReadonlyArray<ProjectedPackage>): Array<ProjectedPackage> {
  return packages.toSorted((a, b) => a.entry.name.localeCompare(b.entry.name));
}

function packagesNamed(names: ReadonlyArray<string>): string {
  return `package ${[...new Set(names)].join(" and package ")}`;
}

/** The packages that require `demand`, such as `package a and package b`. */
export function consumersOf(demand: Demand): string {
  return packagesNamed(demand.consumers.map(consumer => consumer.package));
}

/** The packages that require `demand` and the verb agreeing with them: `package a requires`, `package a and package b require`. */
export function consumersThat(demand: Demand, singular: string, plural: string): string {
  return `${consumersOf(demand)} ${demand.consumers.length === 1 ? singular : plural}`;
}

/** The consumers whose minimum `version` is below. */
function below(demand: Demand, version: string): Array<Consumer> {
  return demand.consumers.filter(consumer => (compareToolVersions(version, consumer.minimum) ?? -1) < 0);
}

function lowConsumers(consumers: ReadonlyArray<Consumer>): string {
  return consumers.map(consumer => `${consumer.minimum} package ${consumer.package} needs`).join(", ");
}

// The owner's machine.toml as far as holds go: its [tools] entries, each read on its own.
const MachineTools = Schema.Struct({ tools: Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))) });

// One exact version, alone or as a mapping's `version` beside the owner's other options.
const ExactVersion = Schema.String.check(Schema.isPattern(exactVersion));

const HeldEntry = Schema.Union([
  ExactVersion,
  Schema.Struct({ version: ExactVersion }).pipe(Schema.decodeTo(Schema.String, { decode: SchemaGetter.transform(entry => entry.version), encode: SchemaGetter.transform(version => ({ version })) })),
]);

/** The office's machine.toml: its text and [tools] entries; undefined when there is none. Fails with why it can't be read. */
const ownerTools = Effect.fnUntraced(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(office.dir, machineFile);
  const bytes = yield* fs.readFile(path).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)), Effect.mapError(error => new OfficeError({ message: error.message })));

  if (bytes === undefined) {
    return undefined;
  }
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  const document = Toml.parse(text);

  if (Result.isFailure(document)) {
    return yield* new OfficeError({ message: document.failure.message });
  }
  const read = decode(MachineTools, document.success, openDecodeOptions);

  if (Result.isFailure(read)) {
    return yield* new OfficeError({ message: "its [tools] isn't a table" });
  }

  return { text, tools: read.success.tools };
});

/** How many dotted parts a version's release number has: 2 for 1.4, 3 for v1.4.4-rc.1. */
function parts(version: string): number {
  return version.replace(/^v/, "").split(/[-+]/)[0].split(".").length;
}

/**
 * Everything admission establishes about the packages' `@office/tools` claims. `registry` reads
 * mise's registry; it is called only when a short name must be resolved.
 */
export const admitTools = Effect.fn("admission.admitTools")(function* (office: Office, packages: ReadonlyArray<ProjectedPackage>, registry: RegistryRead = officeRegistry(office)) {
  const problems: Array<ToolProblem> = [];
  const provided: Array<Provided> = byName(packages).flatMap(item => item.claims.provided.map(provision => ({ name: provision.name, package: item.entry.name, version: item.settings[provision.versionSetting], setting: provision.versionSetting, bin: provision.bin })));
  const providedNames = new Set(provided.map(provider => provider.name));
  const demands = new Map<string, Demand>();
  let known: Result.Result<ToolRegistry, OfficeError> | undefined;

  /** A required tool's canonical name, undefined when mise's registry doesn't name it, or the registry's failure. */
  const lookup = (name: string) => Effect.gen(function* () {
    if (providedNames.has(name) || name.includes(":")) {
      return Result.succeed<string | undefined>(name);
    }

    known ??= yield* Effect.result(registry);

    return Result.map(known, read => canonicalTool(read, name));
  });

  for (const item of byName(packages)) {
    for (const requirement of item.claims.required) {
      const looked = yield* lookup(requirement.name);
      const tool = Result.getOrUndefined(looked);

      if (tool === undefined) {
        problems.push({ packages: [item.entry.name], named: true, message: `package ${item.entry.name} requires tool ${requirement.name}, ${Result.isFailure(looked) ? `but mise's registry can't be read: ${looked.failure.message}` : "which mise's registry doesn't name; require it by its backend-qualified name, such as npm:<package>"}` });

        continue;
      }

      const consumer = { package: item.entry.name, name: requirement.name, minimum: requirement.minimum };
      const demand = demands.get(tool);

      if (demand === undefined) {
        demands.set(tool, { name: tool, floor: requirement.minimum, consumers: [consumer], bin: [...requirement.bin] });

        continue;
      }

      demand.consumers.push(consumer);
      demand.bin = [...new Set([...demand.bin, ...requirement.bin])];

      if ((compareToolVersions(requirement.minimum, demand.floor) ?? 0) > 0) {
        demand.floor = requirement.minimum;
      }
    }
  }

  for (const provider of provided) {
    const demand = demands.get(provider.name);

    if (typeof provider.version !== "string" || !exactVersion.test(provider.version)) {
      problems.push({ packages: [provider.package], named: true, message: `package ${provider.package} provides tool ${provider.name}, but its setting ${provider.setting} doesn't hold an exact version` });

      continue;
    }

    const low = demand === undefined ? [] : below(demand, provider.version);

    if (low.length) {
      problems.push({ packages: [provider.package, ...low.map(consumer => consumer.package)], named: true, message: `package ${provider.package} provides tool ${provider.name} ${provider.version} (its setting ${provider.setting}), below the ${lowConsumers(low)}` });
    }
    const unoffered = demand === undefined ? [] : demand.bin.filter(bin => !provider.bin.includes(bin));

    if (demand !== undefined && unoffered.length) {
      problems.push({ packages: [provider.package, ...demand.consumers.map(consumer => consumer.package)], named: true, message: `${consumersThat(demand, "requires", "require")} executable ${unoffered.join(", ")} of tool ${provider.name}, which package ${provider.package} provides without it (it stages ${provider.bin.join(", ")})` });
    }
  }

  const holds = new Map<string, Hold>();
  const keys = new Map<string, string>();
  const managed = [...demands.values()].filter(demand => !providedNames.has(demand.name));

  const owner = managed.length ? yield* ownerTools(office).pipe(Effect.catch(error => Effect.sync(() => {
    problems.push({ packages: managed.flatMap(demand => demand.consumers.map(consumer => consumer.package)), named: true, message: `${machineFile} can't be read, so the owner's choices for the tools packages require are unknown: ${error.message}` });

    return undefined;
  }))) : undefined;

  for (const [key, value] of Object.entries(owner?.tools ?? {})) {
    const looked = yield* lookup(key);

    // Unknown, a hold of a required tool would be lost: it stops admission instead.
    if (Result.isFailure(looked)) {
      problems.push({ packages: managed.flatMap(demand => demand.consumers.map(consumer => consumer.package)), named: true, message: `mise's registry can't be read, so whether ${machineFile}'s ${key} is a tool the packages require is unknown: ${looked.failure.message}` });

      continue;
    }

    const demand = looked.success === undefined ? undefined : demands.get(looked.success);

    if (demand === undefined || providedNames.has(demand.name)) {
      continue;
    }

    const consumers = demand.consumers.map(consumer => consumer.package);
    const held = decode(HeldEntry, value, openDecodeOptions);
    const other = keys.get(demand.name);

    keys.set(demand.name, key);

    if (other !== undefined) {
      holds.delete(demand.name);
      problems.push({ packages: consumers, named: true, message: `${machineFile} pins tool ${demand.name} twice, as ${other} and as ${key}, which ${consumersThat(demand, "requires", "require")}; keep one entry` });

      continue;
    }

    if (Result.isFailure(held)) {
      problems.push({ packages: consumers, named: true, message: `${machineFile} gives tool ${key} ${JSON.stringify(value)}, which isn't one exact version, and ${consumersThat(demand, "requires", "require")} it as ${demand.name}: pin one exact version there, or remove the entry` });

      continue;
    }

    const prefix = demand.consumers.find(consumer => parts(held.success) < parts(consumer.minimum));

    if (prefix !== undefined) {
      problems.push({ packages: consumers, named: true, message: `${machineFile} gives tool ${key} ${held.success}, a prefix mise matches against several releases, and ${consumersThat(demand, "requires", "require")} it as ${demand.name}: pin one exact release there, such as ${prefix.minimum}, or remove the entry` });

      continue;
    }

    holds.set(demand.name, { key, version: held.success });
    const low = below(demand, held.success);

    if (low.length) {
      problems.push({ packages: low.map(consumer => consumer.package), named: true, message: `${machineFile} pins tool ${key} ${held.success}, below the ${lowConsumers(low)}; raise or remove the pin there` });
    }
  }

  if (owner !== undefined && holds.size && withoutTools(owner.text, new Set([...holds.values()].map(hold => hold.key))) === undefined) {
    problems.push({ packages: managed.flatMap(demand => demand.consumers.map(consumer => consumer.package)), named: true, message: `${machineFile} holds tool ${[...holds.values()].map(hold => hold.key).join(", ")} in a form office can't leave out of what mise loads; write each as key = "version" under [tools]` });
  }

  const exposed = new Map<string, { tool: string; packages: Array<string> }>();

  const claimants = [
    ...[...demands.values()].map(demand => ({ tool: demand.name, packages: demand.consumers.map(consumer => consumer.package), bin: demand.bin })),
    ...provided.map(provider => ({ tool: provider.name, packages: [provider.package], bin: provider.bin })),
  ];

  for (const claimant of claimants) {
    for (const bin of claimant.bin) {
      const first = exposed.get(bin);

      if (first === undefined) {
        exposed.set(bin, claimant);
      } else if (first.tool !== claimant.tool) {
        problems.push({ packages: [...new Set([...first.packages, ...claimant.packages])], named: true, message: `executable ${bin} is claimed by tool ${first.tool} (${packagesNamed(first.packages)}) and tool ${claimant.tool} (${packagesNamed(claimant.packages)})` });
      }
    }
  }

  return { demands, managed, holds, problems } satisfies Admission;
});

/** The keys of the owner's machine.toml entries that hold shared tools the packages require. */
export const heldKeys = Effect.fn("admission.heldKeys")(function* (office: Office, packages: ReadonlyArray<ProjectedPackage>) {
  return new Set([...(yield* admitTools(office, packages)).holds.values()].map(hold => hold.key));
});

/** Every problem across the packages' `@office/tools` claims, each naming everyone involved. */
export const toolProblems = Effect.fn("admission.toolProblems")(function* (office: Office, packages: ReadonlyArray<ProjectedPackage>, registry: RegistryRead = officeRegistry(office)) {
  return (yield* admitTools(office, packages, registry)).problems;
});
