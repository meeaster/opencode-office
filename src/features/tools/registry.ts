// Which tool a name stands for, from mise's own registry: a short name or an alias stands for the
// first backend the registry lists for it, the one mise prefers; a backend-qualified name stands
// for itself. Read offline from the operation's one mise (src/features/tools/host.ts), without any
// config file, whose aliases and settings would make the answer depend on the machine.
import { Effect, FileSystem } from "effect";

import { managedMisePath } from "./tools-root.ts";
import { machineFolders } from "../machine/paths.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { defaultPins } from "../../versions.ts";
import { Mise } from "./mise/mise.ts";
import type { ToolRegistry } from "./mise/mise.ts";
import { readApplied } from "./runtime-pins.ts";

export type { ToolRegistry } from "./mise/mise.ts";

/** The backend-qualified tool `name` stands for, or undefined for a short name the registry lacks. */
export function canonicalTool(registry: ToolRegistry, name: string): string | undefined {
  return name.includes(":") ? name : registry.get(name);
}

/** Reads a registry when it is run; admission runs it only when a short name must be resolved. */
export type RegistryRead = Effect.Effect<ToolRegistry, OfficeError, Mise | FileSystem.FileSystem>;

/** The registry of the mise at `mise`, an absolute path, read once per executable. Fails when it can't answer. */
export const miseRegistry = (mise: string) => Mise.use(service => service.registry(mise));

/** The mise an operation on the shared tools runs, by its real absolute path, and the version that file reports. */
export type AttestedMise = { path: string; version: string };

/** The mise version the shared tools of `office` run: the one office up applied, else, before anything is applied, office.yaml's `tools.mise` or the release's default. */
export const misePin = Effect.fn("registry.misePin")(function* (office: Pick<Office, "tools" | "state">) {
  const applied = (yield* readApplied(office))?.pins.mise.version;

  return applied === undefined ? { version: office.tools.runtimes.mise.version ?? defaultPins.mise.version, applied: false } : { version: applied, applied: true };
});

/**
 * The mise an operation on the shared tools finds: the office's private copy when installed, else
 * the copy on PATH outside its wrappers and mise's shims, by its real absolute path, with the
 * version that file reports; `executable` is the path as found.
 */
export const hostMise = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const mise = yield* Mise;
  const executable = yield* mise.executable;
  const path = executable === undefined ? undefined : yield* fs.realPath(executable).pipe(Effect.mapError(error => new OfficeError({ message: error.message })));
  const version = path === undefined ? undefined : yield* mise.version(path);

  return { executable, path, version };
});

/**
 * The one mise every step of an operation on the shared tools runs (registry, planning and
 * staging): the host's mise (`hostMise`), required to report exactly `pin`.
 */
const toolsMise = Effect.fnUntraced(function* (pin: { version: string; applied: boolean }) {
  const { executable, path, version } = yield* hostMise();

  if (path !== undefined && version === pin.version) {
    return { path, version } satisfies AttestedMise;
  }
  const found = path === undefined ? "there is no mise on PATH or in office's host tools" : `${path} reports ${version ?? "no version"}`;
  const managed = executable === managedMisePath(yield* machineFolders);

  if (pin.applied) {
    const remedy = managed ? `office setup --install-deps installs mise ${pin.version} in the office's host-tools` : `install mise ${pin.version} on the host PATH, or office setup --install-deps installs it in the office's host-tools`;

    return yield* new OfficeError({ message: `the shared tools run only mise ${pin.version}, the version office up applied for this office (office up --upgrade applies office.yaml tools.mise), but ${found}; office doesn't install, replace or repin your mise for them: ${remedy}` });
  }

  const remedy = managed ? `install mise ${pin.version} in the office's host-tools, or pin its installed version` : `install mise ${pin.version} on the host PATH, or pin the version you run`;

  return yield* new OfficeError({ message: `the shared tools run only mise ${pin.version}, the version this office pins (office.yaml tools.mise), but ${found}; office doesn't install, replace or repin your mise for them: ${remedy} in office.yaml and run office pin` });
});

/** The mise the shared tools of `office` run: its applied pin (`misePin`, `toolsMise`). */
export const officeMise = Effect.fn("registry.officeMise")(function* (office: Pick<Office, "tools" | "state">) {
  return yield* toolsMise(yield* misePin(office));
});

/** The registry of the mise the shared tools of `office` run (`officeMise`). */
export const officeRegistry = Effect.fn("registry.officeRegistry")(function* (office: Pick<Office, "tools" | "state">) {
  return yield* miseRegistry((yield* officeMise(office)).path);
});
