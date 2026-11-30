// Which tool a name stands for, from mise's own registry: a short name or an alias stands for the
// first backend the registry lists for it, the one mise prefers; a backend-qualified name stands
// for itself. Read offline from the operation's one mise (src/features/tools/host.ts), without any
// config file, whose aliases and settings would make the answer depend on the machine.
import { Effect, FileSystem } from "effect";

import { managedMisePath } from "./tools-root.ts";
import { machineFolders } from "../machine/paths.ts";
import { type Office, OfficeError } from "../../office.ts";
import { defaultPins } from "../../versions.ts";
import { Mise, type ToolRegistry } from "./mise/mise.ts";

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

/** The mise version an office pins: office.yaml's `tools.mise`, else the release's default. */
function misePin(office: Pick<Office, "tools">): string {
  return office.tools.runtimes.mise.version ?? defaultPins.mise.version;
}

/**
 * The one mise every step of an operation on the shared tools runs (registry, planning and
 * staging): the office's private copy when installed, else the copy on PATH outside its wrappers
 * and mise's shims. Use its real absolute path and require it to report exactly `pin`.
 */
const toolsMise = Effect.fnUntraced(function* (pin: string) {
  const fs = yield* FileSystem.FileSystem;
  const mise = yield* Mise;
  const executable = yield* mise.executable;
  const path = executable === undefined ? undefined : yield* fs.realPath(executable).pipe(Effect.mapError(error => new OfficeError({ message: error.message })));
  const version = path === undefined ? undefined : yield* mise.version(path);

  if (path !== undefined && version === pin) return { path, version } satisfies AttestedMise;
  const found = path === undefined ? "there is no mise on PATH or in office's host tools" : `${path} reports ${version ?? "no version"}`;

  const remedy = executable === managedMisePath(yield* machineFolders) ? `install mise ${pin} in the office's host-tools, or pin its installed version` : `install mise ${pin} on the host PATH, or pin the version you run`;

  return yield* new OfficeError({ message: `the shared tools run only mise ${pin}, the version this office pins (office.yaml tools.mise), but ${found}; office doesn't install, replace or repin your mise for them: ${remedy} in office.yaml and run office pin` });
});

/** The mise the shared tools of `office` run: its pin (`toolsMise`). */
export const officeMise = Effect.fn("registry.officeMise")(function* (office: Pick<Office, "tools">) {
  return yield* toolsMise(misePin(office));
});

/** The registry of the mise the shared tools of `office` run (`officeMise`). */
export const officeRegistry = Effect.fn("registry.officeRegistry")(function* (office: Pick<Office, "tools">) {
  return yield* miseRegistry((yield* officeMise(office)).path);
});
