// The one writer of user unit files this package owns by hash. Each destination has one record of
// the bytes written there, kept in the package's machine folder by whoever wrote it (units.ts,
// timers.ts). Whoever keeps the record decides when a unit starts or restarts; this module only says
// whether the package may write or remove a destination, writes whole files and reloads the user
// manager after a change.
//
// A destination is the package's only while its file is the recorded bytes and systemd loads it
// from that file alone: a file nobody recorded (the user's, another office's or a former owner's),
// an edited one, a unit loaded from another file that shadows it, or a drop-in all refuse.
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { Config, Effect, FileSystem } from "effect";
import type { PlatformError } from "effect";
import { PackageError } from "@office/core/sdk";
import { UserSystemd } from "./user-systemd.ts";
import type { UnitState } from "./user-systemd.ts";

/** The variable naming the user unit folder this package writes, which a test or a timer's job reads. */
export const unitDirVariable = "OFFICE_SYSTEMD_USER_DIR";

const text = (name: string) => Config.String(name).pipe(Config.withDefault(""));

/** The user unit folder this package writes: `$OFFICE_SYSTEMD_USER_DIR`, else `$XDG_CONFIG_HOME/systemd/user`. */
export const unitFolder = Effect.gen(function* () {
  const own = yield* text(unitDirVariable);

  if (own) {
    return own;
  }
  const config = yield* text("XDG_CONFIG_HOME");
  const home = (yield* text("HOME")) || homedir();

  return join(config && isAbsolute(config) ? resolve(config) : join(home, ".config"), "systemd/user");
}).pipe(Effect.orDie);

export const fsFailure = (error: PlatformError.PlatformError) => new PackageError({ message: error.message });

/** Replaces `path` whole by rename, from a temporary written beside it. */
export const atomicWrite = Effect.fn("systemd.atomicWrite")(function* (path: string, content: string, mode: number = 0o600) {
  const fs = yield* FileSystem.FileSystem;
  const temporary = join(dirname(path), `${basename(path)}.${randomBytes(8).toString("hex")}.new`);

  yield* fs.makeDirectory(dirname(path), { recursive: true });
  yield* fs.writeFile(temporary, new TextEncoder().encode(content), { mode, flag: "wx" }).pipe(
    Effect.andThen(fs.rename(temporary, path)),
    Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
  );
}, Effect.mapError(fsFailure));

// systemd splits these lines on spaces and expands % specifiers, and ExecStart also $ variables.
export function quoted(value: string): string {
  return `"${value.replaceAll("\\", String.raw`\\`).replaceAll('"', String.raw`\"`).replaceAll("\r", String.raw`\r`).replaceAll("\n", String.raw`\n`).replaceAll("%", "%%")}"`;
}

export function argument(value: string): string {
  // "$$$$" is the replacement pattern for a literal "$$", systemd's escape for "$".
  return quoted(value).replaceAll("$", "$$$$");
}

export function unitSha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Whether a unit's process is up or on its way up; a unit in this state is held, not started. */
export function running(state: UnitState): boolean {
  return ["active", "activating", "reloading"].includes(state.active);
}

/** Fails when systemd loads `file` from anywhere but `dir`, the unit folder this package writes. */
export const requireLocalUnit = Effect.fn("systemd.requireLocalUnit")(function* (dir: string, file: string) {
  const { fragment } = yield* (yield* UserSystemd).state(file);

  if (fragment !== "" && fragment !== join(dir, file)) {
    return yield* new PackageError({ message: `${file} is loaded from ${fragment}; office leaves it alone` });
  }
});

/** What is at `path`, without following a link; undefined when nothing is. */
const lstatAt = (path: string) => Effect.flatMap(FileSystem.FileSystem, fs => fs.lstat(path).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined))));

/**
 * Why the package may not write or remove `name` in `dir`, or undefined when it may. `recorded`
 * is the SHA-256 its owner recorded, undefined when it never wrote it.
 */
export const ownershipProblem = Effect.fn("unitFiles.ownershipProblem")(function* (dir: string, name: string, recorded: string | undefined, state: UnitState) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(dir, name);
  const info = yield* lstatAt(path);

  if (info !== undefined && recorded === undefined) {
    return `${path} exists and office didn't write it; office leaves it alone`;
  }

  if (info !== undefined && (info.type !== "File" || unitSha256(yield* fs.readFile(path)) !== recorded)) {
    return `${path} changed since office wrote it; office leaves it alone`;
  }

  if (state.fragment !== "" && state.fragment !== path) {
    return `${name} is loaded from ${state.fragment}, not ${path}; office leaves it alone`;
  }

  if (state.dropIns !== "" && !(yield* dropInsGone(state))) {
    return `${name} has drop-ins (${state.dropIns}); remove them before office manages it`;
  }

  return undefined;
}, Effect.catchTag("PlatformError", error => Effect.fail(fsFailure(error))));

/**
 * Whether the drop-ins systemd lists are only its stale view: it needs a reload and none of them
 * is on disk any more, so the reload that comes before any activation drops them.
 */
const dropInsGone = Effect.fnUntraced(function* (state: UnitState) {
  if (!state.stale) {
    return false;
  }

  for (const path of state.dropIns.split(" ")) {
    if (!isAbsolute(path) || (yield* lstatAt(path)) !== undefined) {
      return false;
    }
  }

  return true;
});

/**
 * Why the package may not start or restart `name` now, after any reload: `ownershipProblem`, or
 * systemd not loading it from exactly the recorded file. A shadowing file or drop-in that only a
 * reload brought in shows here.
 */
export const activationProblem = Effect.fn("unitFiles.activationProblem")(function* (dir: string, name: string, recorded: string, state: UnitState) {
  const path = join(dir, name);

  return (yield* ownershipProblem(dir, name, recorded, state)) ?? (state.fragment === path ? undefined : `${name} isn't loaded from ${path}; office leaves it alone`);
});

/**
 * Why the package may not install `text` as one named unit: `Also=` enables and disables other
 * units with it, and `Alias=` links it under other names, so either reaches past the destination it
 * owns. Found on any line, whatever its section, as systemd reads a key only at a line's start.
 */
export function installProblem(unitText: string): string | undefined {
  const found = /^[ \t]*(Also|Alias)[ \t]*=/m.exec(unitText)?.[1];

  if (found !== undefined) {
    return `its [Install] ${found}= would enable or link units beyond its own; office installs only the one unit`;
  }
}

/** Whether the recorded file is on disk; `ownershipProblem` has already said it is the recorded bytes when it is. */
export const unitPresent = Effect.fn("unitFiles.unitPresent")(function* (dir: string, name: string) {
  return (yield* lstatAt(join(dir, name))) !== undefined;
}, Effect.catchTag("PlatformError", error => Effect.fail(fsFailure(error))));

/**
 * Writes a destination's whole file, has its owner `record` the SHA-256 at once (so a failure after
 * the write leaves a file the package still owns), enables it when asked, and then reloads the
 * manager once. `systemctl enable --no-reload` alone leaves the unit needing a reload, so the
 * reload comes after the enablement. Check `ownershipProblem` first.
 */
export const writeUnit = Effect.fn("unitFiles.writeUnit")(function* (dir: string, name: string, content: string, { enable = false, record }: { enable?: boolean; record: (sha256: string) => Effect.Effect<void, PackageError, FileSystem.FileSystem> }) {
  yield* atomicWrite(join(dir, name), content, 0o644);
  yield* record(unitSha256(content));

  if (enable) {
    yield* enableUnit(name);
  } else {
    yield* (yield* UserSystemd).reload;
  }
});

/** Enables a unit, then reloads the manager once, so it isn't left needing a reload. */
export const enableUnit = Effect.fn("unitFiles.enableUnit")(function* (name: string) {
  const systemd = yield* UserSystemd;

  yield* systemd.enable([name], { reload: false });
  yield* systemd.reload;
});

/**
 * Removes the links `systemctl enable` left for `name` in the folder's `.wants`, `.requires` and
 * `.upholds` folders once its file is gone, which `systemctl disable` no longer can; whether it
 * removed any. A link there of that name pointing anywhere but the recorded file is refused, before any goes.
 */
const removeEnablementLinks = Effect.fnUntraced(function* (dir: string, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(dir, name);
  const links: Array<string> = [];

  if ((yield* lstatAt(dir))?.type !== "Directory") {
    return false;
  }

  for (const folder of yield* fs.readDirectoryEntries(dir)) {
    if (folder.type !== "Directory" || !/\.(wants|requires|upholds)$/.test(folder.name)) {
      continue;
    }
    const link = join(dir, folder.name, name);
    const info = yield* lstatAt(link);

    if (info === undefined) {
      continue;
    }

    if (info.type !== "SymbolicLink" || (yield* fs.readLink(link)) !== path) {
      return yield* new PackageError({ message: `${path} is gone, but ${link} isn't the link systemctl enable made for it; office keeps its record. Remove the link yourself, then retry` });
    }
    links.push(link);
  }

  for (const link of links) {
    yield* fs.remove(link);
  }

  return links.length > 0;
});

/**
 * Stops, disables and deletes a destination the package wrote, then reloads the manager. Check
 * `ownershipProblem` first. A file already gone while systemd still has the unit loaded or running
 * is refused, so its owner keeps the record; otherwise only its enablement links are left to remove.
 */
export const removeUnit = Effect.fn("unitFiles.removeUnit")(function* (dir: string, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const systemd = yield* UserSystemd;

  if (!(yield* unitPresent(dir, name))) {
    const state = yield* systemd.state(name);

    if (running(state) || state.fragment === join(dir, name)) {
      return yield* new PackageError({ message: `${join(dir, name)} is gone, but systemd still has ${name} ${running(state) ? `running as PID ${state.pid}` : "loaded"}; office keeps its record. Stop it and run systemctl --user daemon-reload, then retry` });
    }

    if (yield* removeEnablementLinks(dir, name)) {
      yield* systemd.reload;
    }

    return;
  }

  yield* systemd.disable([name]);
  yield* fs.remove(join(dir, name));
  yield* systemd.reload;
}, Effect.catchTag("PlatformError", error => Effect.fail(fsFailure(error))));
