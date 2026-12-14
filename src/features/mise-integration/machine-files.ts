import { basename, join, relative } from "node:path";
import { Effect, FileSystem, Result } from "effect";
import type { PlatformError } from "effect";

import type { GatheredPackage } from "../../gather.ts";
import { miseConfigOverride } from "../../lib/env.ts";
import { sha256 } from "../../lib/hash.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { stillRecorded } from "../machine/owned-files.ts";
import type { PlanContext, WantedFile } from "../machine/owned-files.ts";
import { machineFolders } from "../machine/paths.ts";
import type { LinkFile, MachineFile } from "../machine/record.ts";
import { heldKeys } from "../tools/admission.ts";
import { machineFile } from "../../machine-file.ts";
import { fragmentOwner, machineFiles, ownerProjection } from "./delivery.ts";

const platformFailure = (error: PlatformError.PlatformError) => Effect.fail(new OfficeError({ message: error.message }));

/** mise's global config folder: `$OFFICE_MISE_CONFIG_DIR`, else as mise finds it, `$MISE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/mise`, else `~/.config/mise`. */
const miseConfigDir = Effect.gen(function* () {
  return (yield* miseConfigOverride) || (yield* machineFolders).mise.CONFIG;
});

/** Where the office's machine-wide files are linked: the global conf.d, which mise loads in every folder. */
export const globalConfD = Effect.fn("mise.globalConfD")(function* () {
  return join(yield* miseConfigDir, "conf.d");
});

/**
 * A link's name in the global conf.d, where mise loads files by name and the last wins: each
 * package's fragment (its setup), then machine.mise.toml, so the owner's choices win. No dot
 * before .toml: mise reads `<name>.<env>.toml` there as a fragment for MISE_ENV=<env> only.
 */
export function linkName(office: Office, file: string): string {
  if (file === join(office.dir, machineFile)) {
    return `office-${office.name}-2-machine.toml`;
  }

  return `office-${office.name}-1-${basename(file, ".toml")}.toml`;
}

function owner(file: MachineFile): string {
  return file.package === null ? "the office's own" : `package ${file.package}`;
}

/** The links the office wants in the global conf.d: one per machine-wide file, each package's fragment and machine.mise.toml. */
const wantedLinks = Effect.fnUntraced(function* (office: Office) {
  const confD = yield* globalConfD();
  const links: Array<WantedFile> = [];

  for (const target of yield* machineFiles(office)) {
    const file: LinkFile = { kind: "link", path: join(confD, linkName(office, target)), package: (yield* fragmentOwner(target)) ?? null, target };

    links.push({ file, what: `${relative(office.dir, target)} (${owner(file)})`, made: file.package === null ? ", so its tools apply in every folder on this machine" : ", so its setup applies in every folder on this machine" });
  }

  return links;
});

/**
 * machine.mise.toml's entry: its link, or, while it holds shared tools the packages require, a file
 * of it without them (ownerProjection), so mise's global config activates none of their desired
 * versions; only office's applied tools run them.
 */
const ownerFile = Effect.fnUntraced(function* (office: Office, entry: WantedFile, packages: ReadonlyArray<GatheredPackage>) {
  const fs = yield* FileSystem.FileSystem;

  if (entry.file.kind !== "link" || entry.file.target !== join(office.dir, machineFile)) {
    return entry;
  }
  const held = yield* heldKeys(office, packages);

  if (held.size === 0) {
    return entry;
  }
  const projected = ownerProjection(yield* fs.readFileString(entry.file.target), held);

  if (Result.isFailure(projected)) {
    return yield* new OfficeError({ message: projected.failure });
  }
  const text = projected.success;

  return { file: { kind: "file", path: entry.file.path, package: null, sha256: sha256(text) }, what: `${machineFile} without the shared tools office installs (${[...held].join(", ")})`, made: ", so its other tools apply in every folder on this machine", text } satisfies WantedFile;
});

export const wantedMiseFiles = Effect.fn("mise.wantedMiseFiles")(function* ({ office, record, packages, unread }: PlanContext) {
  const wanted: Array<WantedFile> = [];

  for (const entry of yield* wantedLinks(office)) {
    const { file } = entry;

    if (file.package !== null && unread.has(file.package) && !(yield* stillRecorded(record, file))) {
      continue;
    }

    wanted.push(yield* ownerFile(office, entry, packages));
  }

  return wanted;
}, Effect.catchTag("PlatformError", platformFailure));

export const prepareConfD = Effect.fn("mise.prepareConfD")(function* () {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(yield* globalConfD(), { recursive: true });
}, Effect.catchTag("PlatformError", platformFailure));

export const miseRemovalReason = Effect.fn("mise.miseRemovalReason")(function* (office: Office, file: MachineFile) {
  if (file.package !== null) {
    return `as ${owner(file)} no longer has a fragment`;
  }
  const own = join(office.dir, machineFile);
  const current = linkName(office, own);
  const name = basename(file.path);

  if (name.startsWith(`office-${office.name}-2-`) && name !== current && (yield* (yield* FileSystem.FileSystem).exists(own))) {
    return `as ${machineFile} is now linked as ${current}`;
  }

  return undefined;
}, Effect.catchTag("PlatformError", platformFailure));
