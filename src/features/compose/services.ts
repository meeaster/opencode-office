// Package services: a package with a compose.yaml at its root adds services to the office's compose
// project, office-<name>, in either mode.
//
// `office up` runs a copy of each package's compose file kept in the state folder, as it runs the
// versions it last applied: a package new to the office is applied at once, a changed file waits
// for `office up --upgrade`, and a package that left office.ts stops contributing. Each copy is
// reached through a generated include file, because Compose resolves relative paths of every `-f`
// file against the first file's folder; an include gives the copy the package's folder as its
// project directory, and its own env files (the package's generated secrets, its settings, and the
// paths of its service secrets' files) for interpolation.
import { join } from "node:path";

import { Effect, FileSystem, Result, Schema } from "effect";
import { parse, stringify } from "yaml";

import { settingVariable, spawnsOfficeName } from "../../loader/sources/manifest-schema.ts";
import { OfficeError, readEnvFile } from "../../office.ts";
import { decode } from "../../parse.ts";
import { say } from "../../report/index.ts";
import { ScalarSetting } from "../../schema.ts";
import type { SettingValue } from "../../schema.ts";
import { ComposeFile } from "./compose-schema.ts";

type Project = { name: string; state: string };

/** A readable selection. A directory without compose.yaml still claims its namespace. */
export type ComposeSource = {
  name: string;
  namespace: string;
  dir: string;
  settings: Record<string, SettingValue>;
  spawnLabel?: string;
  /** The boolean setting without which its compose.yaml doesn't count. */
  servicesSetting?: string;
};

/** Whether the package's services setting is off, so its compose.yaml doesn't count. */
export function servicesOff(installed: ComposeSource): boolean {
  return installed.servicesSetting !== undefined && installed.settings[installed.servicesSetting] !== true;
}

/** The file at a package's root that gives it services. */
export const packageComposeFile = "compose.yaml";

/** The office's own services, which no package may define or change. */
const coreServices = new Set(["opencode"]);

/** Applied Compose copies live in subdirectories here; sibling secret files have a separate owner. */
function servicesState(office: Project): string {
  return join(office.state, "packages");
}

function appliedDir(office: Project, name: string): string {
  return join(servicesState(office), name);
}

/** The file beside a package's applied copy holding its spawns label for this office. */
const spawnsFile = "spawns.label";

export function spawnsLabel(label: string, officeName: string): string {
  return label.replace(spawnsOfficeName, officeName);
}

// A compose file is copied as it is, a leading BOM included.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** A file's text, or undefined when there is none. */
const readText = (path: string) => Effect.gen(function* () {
  return utf8.decode(yield* (yield* FileSystem.FileSystem).readFile(path));
}).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

const readSpawns = (dir: string) => readText(join(dir, spawnsFile)).pipe(Effect.map((text) => text?.trim() || undefined));

/** Each applied package's spawns label for this office, by package name. */
export const appliedSpawns = Effect.fn("composeServices.appliedSpawns")(function* (office: Project) {
  const labels = new Map<string, string>();

  for (const name of (yield* appliedServices(office)).keys()) {
    const label = yield* readSpawns(appliedDir(office, name));

    if (label !== undefined) {
      labels.set(name, label);
    }
  }

  return labels;
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

export function parseCompose(text: string): Result.Result<ComposeFile, Array<string>> {
  try {
    return decode(ComposeFile, parse(text));
  } catch (error) {
    return Result.fail([error instanceof Error ? error.message : String(error)]);
  }
}

/**
 * What is wrong with a package's compose file: every service and top-level named resource must be
 * named after the package's namespace, `<namespace>` or `<namespace>-*`, and every published port must bind 127.0.0.1.
 */
export function composeProblems(namespace: string, text: string): Array<string> {
  if (coreServices.has(namespace)) {
    return [`${namespace} is one of the office's own services, so a package with that namespace can't have a ${packageComposeFile}`];
  }

  const read = parseCompose(text);

  if (Result.isFailure(read)) {
    return read.failure;
  }

  const owned = (key: string) => key === namespace || key.startsWith(`${namespace}-`);
  const problems: Array<string> = [];

  for (const kind of ["services", "volumes", "networks", "configs", "secrets"] as const) {
    for (const key of Object.keys(read.success[kind])) {
      if (!owned(key)) {
        problems.push(`${kind}.${key}: must be named ${namespace} or ${namespace}-*`);
      }
    }
  }

  for (const [service, definition] of Object.entries(read.success.services)) {
    if (definition.network_mode === "host") {
      problems.push(`services.${service}: network_mode host would publish every port beyond 127.0.0.1`);
    }

    for (const [index, port] of (definition.ports ?? []).entries()) {
      if (!port.loopback) {
        problems.push(`services.${service}.ports[${index}]: must bind 127.0.0.1, such as "127.0.0.1:8080:80" or host_ip: 127.0.0.1`);
      }
    }
  }

  return problems;
}

const isScalarSetting = Schema.is(ScalarSetting);

/** A package's settings as an env file for its compose file, each value single-quoted so Compose takes it literally; or why one can't be. */
export function settingsEnv(installed: ComposeSource): Result.Result<string, string> {
  const lines = Object.entries(installed.settings).map(([key, value]): Result.Result<string, string> => {
    if (!isScalarSetting(value)) {
      return Result.succeed("");
    }

    const text = String(value);

    // A single-quoted value can't hold a quote or a line break.
    if (/['\n]/.test(text)) {
      return Result.fail(`package ${installed.name}: setting ${key} holds a quote or a line break, which can't reach its compose file`);
    }

    return Result.succeed(`${settingVariable(installed.namespace, key)}='${text}'\n`);
  });

  return Result.map(Result.all(lines), (texts) => texts.join(""));
}

/** The paths of a package's service secrets' files as an env file, single-quoted like its settings; or why one can't be. */
export function secretFilesEnv(installed: ComposeSource, paths: Readonly<Record<string, string>>): Result.Result<string, string> {
  const bad = Object.entries(paths).find(([, path]) => /['\n]/.test(path));

  return bad === undefined
    ? Result.succeed(Object.entries(paths).map(([key, path]) => `${key}='${path}'\n`).join(""))
    : Result.fail(`package ${installed.name}: the path of ${bad[0]} holds a quote or a line break, which can't reach its compose file`);
}

/** A change to the compose file a package runs: `from` the applied copy, `to` the package's current file; undefined is none. */
type ServiceChange = { name: string; from: string | undefined; to: string | undefined };

/**
 * Which packages' compose files to apply now, and which wait for `--upgrade`. `current` holds each
 * readable package office.ts lists, with its file or undefined; `listed`, every package it lists,
 * so one that can't be read keeps its applied copy; `off`, the readable ones whose services setting
 * is off. A package new to the office, and the removal of one that left office.ts or turned its
 * services off, apply without `--upgrade`.
 */
export function planServices(current: ReadonlyMap<string, string | undefined>, applied: ReadonlyMap<string, string>, listed: ReadonlySet<string>, upgrade: boolean, off: ReadonlySet<string> = new Set()) {
  const apply: Array<ServiceChange> = [];
  const pending: Array<string> = [];

  for (const name of [...new Set([...current.keys(), ...applied.keys()])].sort()) {
    const from = applied.get(name);

    if (!listed.has(name)) {
      if (from !== undefined) {
        apply.push({ name, from, to: undefined });
      }

      continue;
    }

    if (!current.has(name)) {
      continue;
    }

    // A setting the owner turned off stops the services at once, as leaving office.ts does.
    if (off.has(name)) {
      if (from !== undefined) {
        apply.push({ name, from, to: undefined });
      }

      continue;
    }

    const to = current.get(name);

    if (to === from) {
      continue;
    }

    if (from === undefined || upgrade) {
      apply.push({ name, from, to });
    } else {
      pending.push(name);
    }
  }

  return { apply, pending };
}

/** Each package's applied compose file, by package name. */
export const appliedServices = Effect.fn("composeServices.appliedServices")(function* (office: Project) {
  const fs = yield* FileSystem.FileSystem;
  const dir = servicesState(office);
  const applied = new Map<string, string>();

  if (!(yield* fs.exists(dir))) {
    return applied;
  }

  for (const entry of yield* fs.readDirectoryEntries(dir)) {
    const copy = entry.type === "Directory" ? yield* readText(join(dir, entry.name, packageComposeFile)) : undefined;

    if (copy !== undefined) {
      applied.set(entry.name, copy);
    }
  }

  return applied;
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

/** The include file of each package's applied compose file, in package-name order, for `docker compose -f`. */
export const serviceFiles = Effect.fn("composeServices.serviceFiles")(function* (office: Project) {
  const fs = yield* FileSystem.FileSystem;
  const files: Array<string> = [];

  for (const name of [...(yield* appliedServices(office)).keys()].sort()) {
    const file = join(appliedDir(office, name), "include.yaml");

    if (yield* fs.exists(file)) {
      files.push(file);
    }
  }

  return files;
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

/** The env file beside a package's applied copy holding its service secrets' paths. */
const secretFilesFile = "secret-files.env";

/** Applied settings and service secrets' paths win over shell variables, just as they do for a package's plugin. */
export const serviceSettings = Effect.fn("composeServices.serviceSettings")(function* (office: Project) {
  const settings: Record<string, string> = {};

  for (const name of (yield* appliedServices(office)).keys()) {
    // These files hold single-quoted literals, unlike the unquoted secrets files.
    for (const file of ["settings.env", secretFilesFile]) {
      for (const [key, value] of Object.entries(yield* readEnvFile(join(appliedDir(office, name), file)))) {
        settings[key] = value.slice(1, -1);
      }
    }
  }

  return settings;
});

/** The package's compose file, or undefined when it has none or its services setting is off. */
const currentFile = (installed: ComposeSource) => servicesOff(installed) ? Effect.succeed(undefined) : readText(join(installed.dir, packageComposeFile));

/** What `office check` says of a package's services: what it contributes, its problems, and whether its file waits for `--upgrade`. */
export const serviceStatus = Effect.fn("composeServices.serviceStatus")(function* (office: Project, installed: ComposeSource) {
  const text = yield* currentFile(installed);
  const applied = (yield* appliedServices(office)).get(installed.name);

  if (text === undefined) {
    // Services turned off stop at the next office up, without --upgrade.
    return { services: [], problems: [], pending: applied !== undefined && !servicesOff(installed) };
  }

  const read = parseCompose(text);

  return { services: Result.isSuccess(read) ? Object.keys(read.success.services) : [], problems: composeProblems(installed.namespace, text), pending: applied !== undefined && applied !== text };
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

/**
 * The packages that claim a namespace another package of the office claims too, each with the
 * others: their services, volumes and variables would be the same.
 */
export function sharedNamespaces(installed: ReadonlyArray<ComposeSource>): Map<string, Array<string>> {
  const shared = new Map<string, Array<string>>();

  for (const item of installed) {
    const others = installed.flatMap((other) => (other !== item && other.namespace === item.namespace ? [other.name] : []));

    if (others.length > 0) {
      shared.set(item.name, others);
    }
  }

  return shared;
}

/** What an upgrade replaces: the package and the services and volumes its applied file declares. */
export type UpgradedServices = { name: string; services: Array<string>; volumes: Array<string> };

export const plannedServices = Effect.fn("composeServices.plannedServices")(function* (office: Project, installed: ReadonlyArray<ComposeSource>, listed: ReadonlySet<string>, upgrade: boolean) {
  const current = new Map<string, string | undefined>();

  for (const item of installed) {
    current.set(item.name, yield* currentFile(item));
  }
  const applied = yield* appliedServices(office);
  const off = new Set(installed.flatMap((item) => (servicesOff(item) ? [item.name] : [])));
  const plan = planServices(current, applied, listed, upgrade, off);
  // Know whether to stop the last project before removing its include and env files.
  const active = new Map(applied);
  for (const change of plan.apply) {
    if (change.to === undefined) {
      active.delete(change.name);
    } else {
      active.set(change.name, change.to);
    }
  }
  const files = [...active.keys()].sort().map(name => join(appliedDir(office, name), "include.yaml"));
  return { current, off, plan, files, active };
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/**
 * Decides which package compose files `office up` runs, refusing an invalid one it would apply,
 * and says which wait for `--upgrade`. `upgraded` lists the applied files an upgrade replaces, for
 * backing up first. After backup, apply the definitions, then write each active include with its
 * own prepared environment. Neither planning nor reading applied state needs a secrets provider.
 */
export const prepareServices = Effect.fn("composeServices.prepareServices")(function* (office: Project, installed: ReadonlyArray<ComposeSource>, listed: ReadonlySet<string>, upgrade: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const namespaces = new Map(installed.map((item) => [item.name, item.namespace]));
  const namespaceOf = (name: string) => namespaces.get(name) ?? name;
  const shared = sharedNamespaces(installed);

  if (shared.size > 0) {
    const claims = [...new Set(installed.flatMap((item) => (shared.has(item.name) ? [item.namespace] : [])))].map(
      (namespace) => `packages ${installed.flatMap((item) => (item.namespace === namespace ? [item.name] : [])).join(" and ")} claim the same namespace, ${namespace}`,
    );

    return yield* new OfficeError({ message: `refusing to start package services: ${claims.join("; ")}; give one of them another namespace in its package definition` });
  }

  const { current, off, plan, files, active } = yield* plannedServices(office, installed, listed, upgrade);
  const settingOf = new Map(installed.map((item) => [item.name, item.servicesSetting]));
  const problems = plan.apply.flatMap((change) => (change.to === undefined ? [] : composeProblems(namespaceOf(change.name), change.to).map((problem) => `package ${change.name}: ${packageComposeFile}: ${problem}`)));

  if (problems.length > 0) {
    return yield* new OfficeError({ message: `refusing to start package services:\n${problems.map((line) => `  ${line}`).join("\n")}` });
  }

  if (plan.pending.length > 0) {
    const invalid = plan.pending.filter((name) => composeProblems(namespaceOf(name), current.get(name) ?? "").length > 0);

    yield* say(
      `running the applied compose files of packages ${plan.pending.join(", ")}; office up --upgrade applies their changes${invalid.length > 0 ? ` (${invalid.join(", ")} must be fixed first; office check names the problems)` : ""}`,
      "office: ",
    );
  }

  const upgraded: Array<UpgradedServices> = plan.apply.flatMap((change) => {
    if (change.from === undefined || change.to === undefined) {
      return [];
    }

    const read = parseCompose(change.from);
    const volumes = Result.isSuccess(read) ? Object.entries(read.success.volumes).flatMap(([key, volume]) => (volume?.external === true ? [] : [volume?.name ?? `office-${office.name}_${key}`])) : [];

    return [{ name: change.name, services: Result.isSuccess(read) ? Object.keys(read.success.services) : [], volumes }];
  });

  const include = (item: ComposeSource, environmentPath: (name: string) => string, secretFiles: Readonly<Record<string, string>>) => Effect.gen(function* () {
    const dir = appliedDir(office, item.name);
    const settings = join(dir, "settings.env");
    const files = join(dir, secretFilesFile);

    yield* fs.writeFileString(settings, yield* Effect.fromResult(settingsEnv(item)).pipe(Effect.mapError((message) => new OfficeError({ message }))));
    yield* fs.writeFileString(files, yield* Effect.fromResult(secretFilesEnv(item, secretFiles)).pipe(Effect.mapError((message) => new OfficeError({ message }))));

    // The label describes what the applied copy runs, so a copy waiting for --upgrade keeps its own.
    if (!plan.pending.includes(item.name)) {
      if (item.spawnLabel === undefined) {
        yield* fs.remove(join(dir, spawnsFile), { force: true });
      } else {
        yield* fs.writeFileString(join(dir, spawnsFile), `${spawnsLabel(item.spawnLabel, office.name)}\n`);
      }
    }

    yield* fs.writeFileString(
      join(dir, "include.yaml"),
      `# Written by office up: package ${item.name}'s applied compose file, with its folder for relative paths and its own variables.\n${stringify({
        include: [{ path: join(dir, packageComposeFile), project_directory: item.dir, env_file: [environmentPath(item.name), settings, files] }],
      })}`,
    );
  }).pipe(Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

  const applyDefinitions = (environmentPath: (name: string) => string) => Effect.gen(function* () {
    const dropped: Array<string> = [];

    yield* fs.makeDirectory(servicesState(office), { recursive: true, mode: 0o700 });
    yield* fs.chmod(servicesState(office), 0o700);

    for (const change of plan.apply) {
      const dir = appliedDir(office, change.name);

      if (change.to === undefined) {
        const label = yield* readSpawns(dir);

        if (label !== undefined) {
          dropped.push(label);
        }

        yield* fs.remove(dir, { recursive: true, force: true });
        yield* say(
          off.has(change.name)
            ? `package ${change.name}'s setting ${settingOf.get(change.name)} is off, so its services stop; their volumes stay`
            : listed.has(change.name)
            ? `package ${change.name} no longer has a ${packageComposeFile}, so its services stop; their volumes stay`
            : `package ${change.name} left office.ts, so its services stop; their volumes and ${environmentPath(change.name)} stay`,
          "office: ",
        );

        continue;
      }

      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(join(dir, packageComposeFile), change.to);
      yield* say(`applied package ${change.name}'s ${packageComposeFile}${change.from === undefined ? "" : " (upgraded)"}`, "office: ");
    }

    const running = yield* appliedServices(office);
    const includes = new Map<string, (secretFiles: Readonly<Record<string, string>>) => Effect.Effect<void, OfficeError>>();

    for (const item of installed) {
      if (running.has(item.name)) {
        includes.set(item.name, secretFiles => include(item, environmentPath, secretFiles));
      }
    }

    return { dropped, includes };
  }).pipe(Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

  return { upgraded, applyDefinitions, files, active };
});
