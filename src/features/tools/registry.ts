// Which tool a name stands for, from mise's own registry: a short name or an alias stands for the
// first backend the registry lists for it, the one mise prefers; a backend-qualified name stands
// for itself. Read offline from the operation's one mise (src/features/tools/host.ts), without any
// config file, whose aliases and settings would make the answer depend on the machine.
import { Effect, FileSystem } from "effect";

import { managedMisePath } from "./tools-root.ts";
import { machineFolders } from "../machine/paths.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import type { Lock } from "../../lock-schema.ts";
import { defaultPins, readLock } from "../../versions.ts";
import { Mise } from "./mise/mise.ts";
import type { ToolRegistry } from "./mise/mise.ts";
import { readApplied, wantedPins } from "./runtime-pins.ts";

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

type MiseOffice = Pick<Office, "dir" | "state" | "tools"> & { runtimePins?: Lock; registryVersion?: string };

/** Admission also runs before the first pin. Use the same version pin will resolve, without
 * inventing a lock or making an unpinned runtime available to the rest of the command. */
export const forAdmission = Effect.fn("registry.forAdmission")(function* (office: Office) {
  const registryVersion = office.tools.runtimes.mise.version ?? (yield* readLock(office.dir))?.mise.version ?? defaultPins.mise.version;
  return { ...office, registryVersion };
});

/** Before first up, setup and selection use the verified lock. Later they follow the applied mise. */
export const misePin = Effect.fn("registry.misePin")(function* (office: MiseOffice) {
  const applied = (yield* readApplied(office))?.pins.mise.version;

  if (applied !== undefined) {
    return { version: applied, applied: true };
  }
  if (office.registryVersion !== undefined) {
    return { version: office.registryVersion, applied: false };
  }
  const pins = office.runtimePins ?? (yield* wantedPins(office));

  return { version: pins.mise.version, applied: false };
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

  const source = pin.applied ? "office up applied" : "this office selects";
  const manual = managed ? "" : `install mise ${pin.version} on the host PATH, or `;
  return yield* new OfficeError({ message: `the shared tools run only mise ${pin.version}, the version ${source}, but ${found}; ${manual}run office setup --install-deps --office . from the project root to install it in the office's host-tools. For a new project run office pin first.` });
});

/** The mise the shared tools of `office` run: its applied pin (`misePin`, `toolsMise`). */
export const officeMise = Effect.fn("registry.officeMise")(function* (office: MiseOffice) {
  return yield* toolsMise(yield* misePin(office));
});

/** The registry of the mise the shared tools of `office` run (`officeMise`). */
export const officeRegistry = Effect.fn("registry.officeRegistry")(function* (office: MiseOffice) {
  return yield* miseRegistry((yield* officeMise(office)).path);
});
