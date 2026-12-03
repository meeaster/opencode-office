import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import type { Entries } from "../../../sdk/index.ts";
import { opencode } from "../../../packages/opencode/handles.ts";
import { assetPath } from "../../../packages/opencode/paths.ts";
import { OfficeError } from "../../office.ts";
import { officeFailure, typeAt } from "./files.ts";

// Portable package-relative names, so a registered path never leads outside its package.
export const Asset = Schema.String.check(Schema.isPattern(assetPath));
const Bundle = Asset.check(Schema.makeFilter((path) => path.endsWith(".cjs")));
export const AssetPaths = Schema.Struct({ server: Schema.optionalKey(Asset), panel: Schema.optionalKey(Bundle) });

export type AssetPaths = typeof AssetPaths.Type;

export const validateAssets = Effect.fn("opencode.validateAssets")(function* (root: string, dir: string, paths: AssetPaths) {
  const fs = yield* FileSystem.FileSystem;

  for (const [part, path] of Object.entries(paths)) {
    const dest = join(dir, path);
    const inside = relative(root, dest);
    const type = yield* typeAt(dest);

    const managed = join(root, ".office/packages");
    const expected = dirname(dir) === managed ? join(yield* fs.realPath(managed), basename(dir), path) : join(yield* fs.realPath(root), inside);
    const refused = inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside) || type !== (part === "server" ? "Directory" : "File") || (yield* fs.realPath(dest)) !== expected;

    if (refused) {
      return yield* new OfficeError({ message: `OpenCode ${part} asset must be an existing ${part === "server" ? "directory" : "regular file"} inside the package, without redirected paths: ${path}` });
    }
  }
}, officeFailure);

/**
 * What each package registered with `opencode.plugins.add` and `opencode.panels.add`, by package,
 * read from a complete gathering. The registries' keys already allow one of each per package.
 */
export function contributedAssets(entries: Entries): Map<string, AssetPaths> {
  const assets = new Map<string, AssetPaths>();

  for (const { owner, value } of entries(opencode.plugins)) {
    assets.set(owner, { server: value.directory });
  }

  for (const { owner, value } of entries(opencode.panels)) {
    assets.set(owner, { ...assets.get(owner), panel: value.file });
  }

  return assets;
}
