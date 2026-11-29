import { basename, join, relative } from "node:path";
import { Config, Effect, FileSystem, type PlatformError } from "effect";

import type { GatheredPackage } from "../../gather.ts";
import { sha256 } from "../../lib/hash.ts";
import { plain } from "../../lib/plain.ts";
import { type Office, OfficeError } from "../../office.ts";
import { type PlanContext, stillRecorded, type WantedFile } from "../machine/owned-files.ts";
import { miseHome } from "../machine/paths.ts";
import type { LinkFile, MachineFile } from "../machine/record.ts";
import { heldKeys } from "../tools/admission.ts";
import { fragmentOwner, machineFile, machineFiles, ownerProjection } from "./delivery.ts";

export const miseConfigVariable = "OFFICE_MISE_CONFIG_DIR";

const platformFailure = (error: PlatformError.PlatformError) => Effect.fail(new OfficeError(error.message));

/** mise's global config folder: `$OFFICE_MISE_CONFIG_DIR`, else as mise finds it, `$MISE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/mise`, else `~/.config/mise`. */
const miseConfigDir = Effect.gen(function* () {
  return (yield* Config.String(miseConfigVariable).pipe(Config.withDefault(""), Effect.orDie)) || (yield* plain(() => miseHome("CONFIG")));
});

/** Where the office's machine-wide files are linked: the global conf.d, which mise loads in every folder. */
export const globalConfD = Effect.fn("mise.globalConfD")(function* () {
  return join(yield* miseConfigDir, "conf.d");
});

/**
 * A link's name in the global conf.d, where mise loads files by name and the last wins: each
 * package's fragment (its setup), then machine.toml, so the owner's choices win.
 */
export function linkName(office: Office, file: string): string {
  if (file === join(office.dir, machineFile)) return `office-${office.name}-2-machine.toml`;

  return `office-${office.name}-1-${basename(file, ".toml")}.toml`;
}

function owner(file: MachineFile): string {
  return file.package === null ? "the office's own" : `package ${file.package}`;
}

/** The links the office wants in the global conf.d: one per machine-wide file, each package's fragment and machine.toml. */
const wantedLinks = Effect.fnUntraced(function* (office: Office) {
  const confD = yield* globalConfD();
  const links: WantedFile[] = [];

  for (const target of yield* machineFiles(office)) {
    const file: LinkFile = { kind: "link", path: join(confD, linkName(office, target)), package: (yield* fragmentOwner(target)) ?? null, target };

    links.push({ file, what: `${relative(office.dir, target)} (${owner(file)})`, made: file.package === null ? ", so its tools apply in every folder on this machine" : ", so its setup applies in every folder on this machine" });
  }

  return links;
});

/**
 * machine.toml's entry: its link, or, while it holds shared tools the packages require, a file
 * of it without them (ownerProjection), so mise's global config activates none of their desired
 * versions; only office's applied tools run them.
 */
const ownerFile = Effect.fnUntraced(function* (office: Office, entry: WantedFile, packages: readonly GatheredPackage[]) {
  const fs = yield* FileSystem.FileSystem;

  if (entry.file.kind !== "link" || entry.file.target !== join(office.dir, machineFile)) return entry;
  const held = yield* plain(() => heldKeys(office, packages));

  if (held.size === 0) return entry;
  const text = ownerProjection(yield* fs.readFileString(entry.file.target), held);

  return { file: { kind: "file", path: entry.file.path, package: null, sha256: sha256(text) }, what: `${machineFile} without the shared tools office installs (${[...held].join(", ")})`, made: ", so its other tools apply in every folder on this machine", text } satisfies WantedFile;
});

export const wantedMiseFiles = Effect.fn("mise.wantedMiseFiles")(function* ({ office, record, packages, unread }: PlanContext) {
  const wanted: WantedFile[] = [];

  for (const entry of yield* wantedLinks(office)) {
    const { file } = entry;

    if (file.package !== null && unread.has(file.package) && !(yield* stillRecorded(record, file))) continue;

    wanted.push(yield* ownerFile(office, entry, packages));
  }

  return wanted;
}, Effect.catchTag("PlatformError", platformFailure));

export const prepareConfD = Effect.fn("mise.prepareConfD")(function* () {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(yield* globalConfD(), { recursive: true });
}, Effect.catchTag("PlatformError", platformFailure));

export function miseRemovalReason(file: MachineFile): string | undefined {
  if (file.package !== null) return `as ${owner(file)} no longer has a fragment`;
}
