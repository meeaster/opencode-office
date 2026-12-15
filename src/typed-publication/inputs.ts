import { dirname, join, relative, resolve } from "node:path";
import { Effect, FileSystem } from "effect";
import { auxiliaryMembers } from "../../sdk/workspace-members.ts";
import { gitMarkerAbove } from "../exclude-plumbing.ts";
import { runGit } from "../git.ts";
import { sha256 } from "../lib/hash.ts";
import { regularText, workspacePolicy } from "../project/policy.ts";
import { OfficeError } from "../office-error.ts";

const roots = new Set(["office.ts", "packages.ts", "package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"]);
const generated = new Set([".git", ".office", "node_modules", "target", ".pnpm-store", ".turbo", "coverage"]);

export const realDirectory = Effect.fn("publication.realDirectory")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;

  if (resolve(dir) !== dir || (yield* fs.lstat(dir)).type !== "Directory" || (yield* fs.realPath(dir)) !== dir) {
    return yield* new OfficeError({ message: `expected a real directory without redirects: ${dir}` });
  }
});

/** Keep parents of tracked files even if a later ignore rule excludes their folder. */
export const authoringPaths = Effect.fn("publication.authoringPaths")(function* (dir: string) {
  yield* realDirectory(dir);
  if (!(yield* gitMarkerAbove(dir))) {
    return undefined;
  }
  const result = yield* runGit([
    "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "config", "packages", "test",
    ...[...generated].map(name => `:(exclude,glob)**/${name}/**`),
  ], dir);

  if (result.status !== 0) {
    return yield* new OfficeError({ message: `cannot list authoring inputs with Git: ${result.stderr.trim()}` });
  }
  const paths = new Set<string>();
  for (const file of result.stdout.split("\0")) {
    for (let path = file; path && path !== "." && !paths.has(path); path = dirname(path)) {
      paths.add(path);
    }
  }
  return paths;
});

type TreeFile = { path: string; mode: number };
export type FileDigest = TreeFile & { hash: string };

export function treeDigest(files: ReadonlyArray<FileDigest>) {
  return sha256(JSON.stringify(files.map(({ path, mode, hash }) => [path, mode, hash])));
}

function projectInput(path: string, auxiliary: ReadonlySet<string>, paths?: ReadonlySet<string>) {
  if (roots.has(path) || /^tsconfig(?:\.[^/]+)?\.json$/.test(path)) {
    return true;
  }
  const [top, member, file] = path.split("/");
  if (top === "test") {
    if (!member) {
      return auxiliary.size > 0;
    }
    if (!auxiliary.has(`test/${member}`)) {
      return false;
    }
    if (!file || path === `test/${member}/package.json`) {
      return true;
    }
  }
  if (["config", "packages"].includes(path) || /^packages\/[^/]+(?:\/package\.json)?$/.test(path)) {
    return true;
  }
  return /^(?:config|packages|test)\//.test(path) && (!paths || paths.has(path));
}

/** Input and staging walk the same files. Receipt checks instead inspect every entry, including unexpected ones. */
export const treeFiles = Effect.fn("publication.treeFiles")(function* (dir: string, source?: { office?: string; paths?: ReadonlySet<string> }) {
  const fs = yield* FileSystem.FileSystem;
  yield* realDirectory(dir);
  const yaml = source?.office === dir ? yield* regularText(join(dir, "pnpm-workspace.yaml")) : undefined;
  const auxiliary = new Set(yaml === undefined ? [] : auxiliaryMembers((yield* workspacePolicy(yaml)).packages));
  const pending = [""];
  const files: Array<TreeFile> = [];

  for (const folder of pending) {
    for (const name of yield* fs.readDirectory(join(dir, folder))) {
      const path = join(folder, name);
      const full = join(dir, path);
      if (source && (generated.has(name) || name.endsWith(".tsbuildinfo"))) {
        continue;
      }
      if (source?.office && !projectInput(relative(source.office, full), auxiliary, source.paths)) {
        continue;
      }
      const info = yield* fs.lstat(full);
      if (info.type === "Directory") {
        pending.push(path);
      } else if (info.type === "File") {
        files.push({ path, mode: info.mode & 0o7777 });
      } else {
        return yield* new OfficeError({ message: `expected a regular file or directory without redirects: ${full}` });
      }
    }
  }
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
});

export const digestFiles = Effect.fn("publication.digestFiles")(function* (dir: string, files: ReadonlyArray<TreeFile>) {
  const fs = yield* FileSystem.FileSystem;
  const rows = yield* Effect.forEach(files, Effect.fnUntraced(function* (file) {
    return { ...file, hash: sha256(yield* fs.readFile(join(dir, file.path))) };
  }), { concurrency: 8 });

  return treeDigest(rows);
});

export const fingerprint = Effect.fn("publication.fingerprint")(function* (dir: string) {
  const paths = yield* authoringPaths(dir);
  const files = yield* treeFiles(dir, { office: dir, paths });

  if (!files.some(file => file.path === "office.ts")) {
    return yield* new OfficeError({ message: `expected an office.ts file in ${dir}` });
  }
  return yield* digestFiles(dir, files);
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

// New candidates for an extensionless import and changed resolver configuration can redirect
// an import even when every file in the previous bundle is byte-identical.
export const resolutionKey = Effect.fn("publication.resolutionKey")(function* (dir: string, graph: string) {
  const files = yield* treeFiles(dir, { office: dir, paths: yield* authoringPaths(dir) });
  const config = files.filter(file => /(?:^|\/)(?:package|tsconfig(?:\.[^/]+)?)\.json$/.test(file.path));
  return sha256(JSON.stringify([graph, files.map(file => file.path), yield* digestFiles(dir, config)]));
});
