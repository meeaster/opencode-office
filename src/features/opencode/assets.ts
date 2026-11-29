import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { Schema } from "effect";
import type { Entries } from "../../../sdk/index.ts";
import { opencode } from "../../../packages/opencode/handles.ts";
import { assetPath } from "../../../packages/opencode/paths.ts";

// Portable package-relative names, so a registered path never leads outside its package.
export const Asset = Schema.String.check(Schema.isPattern(assetPath));
const Bundle = Asset.check(Schema.makeFilter((path) => path.endsWith(".cjs")));
export const AssetPaths = Schema.Struct({ server: Schema.optionalKey(Asset), panel: Schema.optionalKey(Bundle) });

export type AssetPaths = typeof AssetPaths.Type;

export function validateAssets(root: string, dir: string, paths: AssetPaths) {
  for (const [part, path] of Object.entries(paths)) {
    const dest = join(dir, path);
    const inside = relative(root, dest);
    const info = lstatSync(dest, { throwIfNoEntry: false });

    const managed = join(root, ".office/packages");
    const expected = dirname(dir) === managed ? join(realpathSync(managed), basename(dir), path) : join(realpathSync(root), inside);

    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside) || !(part === "server" ? info?.isDirectory() : info?.isFile()) || realpathSync(dest) !== expected) {
      throw new Error(`OpenCode ${part} asset must be an existing ${part === "server" ? "directory" : "regular file"} inside the package, without redirected paths: ${path}`);
    }
  }
}

/**
 * What each package registered with `opencode.plugins.add` and `opencode.panels.add`, by package,
 * read from a complete gathering. The registries' keys already allow one of each per package.
 */
export function contributedAssets(entries: Entries): Map<string, AssetPaths> {
  const assets = new Map<string, AssetPaths>();

  for (const { owner, value } of entries(opencode.plugins)) assets.set(owner, { server: value.directory });

  for (const { owner, value } of entries(opencode.panels)) assets.set(owner, { ...assets.get(owner), panel: value.file });

  return assets;
}
