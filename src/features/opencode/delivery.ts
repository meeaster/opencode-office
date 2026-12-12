import { dirname, join, relative } from "node:path";
import { Effect, FileSystem, Result } from "effect";
import { SecureRandom } from "effect/crypto";
import { stagingFolder } from "../../../sdk/copy-tree.ts";
import { renameNoReplace } from "../../lib/no-replace.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { officeFailure, typeAt } from "./files.ts";
import { cloneFolder, entries, pluginFolder } from "./ownership.ts";

export { stagingFolder };

/** Sync owns entries in these directories, never the targets of a redirected parent. */
export const requirePluginDestination = Effect.fn("opencode.requirePluginDestination")(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;

  for (const folder of [".opencode", pluginFolder, ".office", cloneFolder, stagingFolder]) {
    const info = yield* fs.lstat(join(office.dir, folder)).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

    if (info && info.type !== "Directory") {
      return yield* new OfficeError({ message: `cannot deliver plugins: ${folder} is not an office directory (refusing to follow or replace it)` });
    }
  }
}, officeFailure);

/** Each `plugins:` entry: its checkout in `.office/plugins/<name>`, linked as `.opencode/plugins/<name>`. */
export function pluginClones(office: Office) {
  return office.plugins.map(plugin => ({ ...plugin, kind: "plugin" as const, dir: join(office.dir, cloneFolder, plugin.name), link: join(office.dir, pluginFolder, plugin.name) }));
}

/** The link text for a clone, from the root's `.opencode/plugins/`. */
export function cloneTarget(name: string) {
  return `../../${cloneFolder}/${name}`;
}

export const withdrawCloneLinks = Effect.fn("opencode.withdrawCloneLinks")(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;
  const selected = new Set(office.plugins.map(plugin => plugin.name));
  const changes: Array<string> = [];
  for (const item of yield* entries(office)) {
    if (item.office && !item.copied && item.target === cloneTarget(item.name) && !selected.has(item.name)) {
      const path = join(pluginFolder, item.name);
      yield* fs.remove(join(office.dir, path));
      changes.push(`unlinked ${path}`);
    }
  }
  return changes;
}, officeFailure);

/**
 * Places the link `path` -> `target`. It is made in `.office/tmp/`, never as a dot-name in a folder
 * OpenCode scans, and renamed into place without replacement. `previous` is the target text of
 * Office's link there to remove first; the new link is made before that removal, so it is a new
 * entry, which OpenCode notices even when the text is the same. Where the filesystem can't rename
 * without replacing, the link is created in place, which also never replaces anything.
 */
export const placeLink = Effect.fn("opencode.placeLink")(function* (office: Office, path: string, target: string, previous?: string) {
  const fs = yield* FileSystem.FileSystem;
  const at = relative(office.dir, path);
  const staging = join(office.dir, stagingFolder);
  yield* fs.makeDirectory(staging, { recursive: true });
  const id = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(Effect.provide(SecureRandom.layerWebCrypto));
  const staged = join(staging, `link-${id}`);

  yield* Effect.scoped(Effect.gen(function* () {
    yield* Effect.acquireRelease(fs.symlink(target, staged), () => fs.remove(staged, { force: true }).pipe(Effect.ignore));
    // What a failure leaves: either nothing changed, or Office's previous link is already gone.
    let outcome = "nothing there was replaced";

    if (previous !== undefined) {
      if ((yield* fs.readLink(path)) !== previous) {
        return yield* new OfficeError({ message: `kept changed ${at}; retry sync after the edit` });
      }
      yield* fs.remove(path);
      outcome = `Office's previous link (to ${previous}) was removed, and no entry of anyone else's was replaced; office sync links it again`;
    }

    yield* fs.makeDirectory(dirname(path), { recursive: true });

    const renamed = yield* renameNoReplace(staged, path).pipe(Effect.result);

    if (Result.isSuccess(renamed)) {
      return;
    }
    const { code } = renamed.failure;

    if (!["EINVAL", "ENOSYS"].includes(code)) {
      return yield* new OfficeError({ message: `could not place ${at} (${code}); ${outcome}` });
    }

    // Exclusive creation.
    yield* fs.symlink(target, path).pipe(Effect.catchTag("PlatformError", () => Effect.gen(function* () {
      const there = (yield* typeAt(path).pipe(Effect.orElseSucceed(() => undefined))) !== undefined;

      return yield* new OfficeError({ message: `could not place ${at}${there ? " (something else appeared there)" : ""}; ${outcome}` });
    })));
  }));
}, officeFailure);
