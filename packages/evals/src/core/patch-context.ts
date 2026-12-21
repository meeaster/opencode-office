import { parsePatch } from "./patch.ts";
import type { PatchFile } from "./patch.ts";

/** The starting commit, read without a checkout. */
export type SourceTree = {
  /** Regular files only. */
  paths: ReadonlyArray<string>;
  read(paths: ReadonlyArray<string>): ReadonlyMap<string, string>;
};
/** Changing what judges see is a new prompt version. */
export const contextRules = {
  version: 1,
  wholeFile: 16_000,
  around: 30,
  aroundTest: 10,
  listing: 60,
  examples: 2,
  exampleBytes: 8000,
};
const isTest = (path: string) =>
  /(?:^|\/)(?:tests?|__tests__|fixtures?)\/|\.(?:test|spec)\./.test(path);
const folder = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const extension = (path: string) => /\.[^./]+$/.exec(path)?.[0] ?? "";
function ancestors(path: string) {
  const dirs = [];
  for (let dir = folder(path); dir; dir = folder(dir)) {
    dirs.push(dir);
  }
  return [...dirs, ""];
}

type Shown = { path: string; why: string; text: string };
function excerpt(body: string, hunks: PatchFile["hunks"], around: number) {
  const lines = body.split("\n");
  const keep = new Set<number>();
  for (const { oldStart, oldLines } of hunks) {
    for (let n = oldStart - around; n < oldStart + oldLines + around; n++) {
      keep.add(n);
    }
  }
  const out: Array<string> = [];
  let skipped = 0;
  for (let n = 1; n <= lines.length + 1; n++) {
    const shown = n <= lines.length && keep.has(n);
    if (n <= lines.length && !shown) {
      skipped++;
      continue;
    }
    if (skipped) {
      out.push(`[lines ${n - skipped}-${n - 1} not shown]`);
      skipped = 0;
    }
    if (shown) {
      out.push(lines[n - 1]);
    }
  }
  return out.join("\n");
}

/**
 * The same source for both patches: existing files either one changes, the
 * repository's own guidance for those folders, and nearby files a new file should resemble.
 * It never says which patch touched what.
 */
export function sourceContext(patches: ReadonlyArray<string>, tree: SourceTree) {
  const files = patches.flatMap(parsePatch);
  const existing = new Set(tree.paths);
  const touched = [...new Set(files.map((f) => f.path))].sort();
  const changed = touched.filter((p) => existing.has(p));
  const created = touched.filter((p) => !existing.has(p));
  const guidance = [
    ...new Set(
      touched.flatMap((p) =>
        ancestors(p).flatMap((dir) => {
          const at = (name: string) => (dir ? `${dir}/${name}` : name);
          return [at("AGENTS.md"), at("CLAUDE.md")].filter((f) => existing.has(f)).slice(0, 1);
        }),
      ),
    ),
  ]
    .filter((p) => !changed.includes(p))
    .sort();
  // The closest existing folder shows what a new file sits next to.
  const nearest = (path: string) => {
    const dir = ancestors(path).find((d) => tree.paths.some((p) => folder(p) === d));
    return dir ?? "";
  };
  const folders = [...new Set(touched.map(nearest))].sort();
  const candidates = [
    ...new Set(
      created.filter((p) => !isTest(p)).map((p) => JSON.stringify([nearest(p), extension(p)])),
    ),
  ]
    .sort()
    .map((key): Array<string> => {
      const [dir, ext]: [string, string] = JSON.parse(key);
      return tree.paths
        .filter(
          (p) => folder(p) === dir && extension(p) === ext && !isTest(p) && !touched.includes(p),
        )
        .toSorted();
    });
  const bodies = tree.read([
    ...new Set([...changed, ...guidance, ...candidates.flatMap((c) => c.slice(0, 40))]),
  ]);
  const body = (path: string) => bodies.get(path) ?? "";
  const shown: Array<Shown> = [
    ...changed.map((path) => {
      const text = body(path);
      const whole = !isTest(path) && text.length <= contextRules.wholeFile;
      return {
        path,
        why: "existing file changed by a patch",
        text: whole
          ? text
          : excerpt(
              text,
              files.filter((f) => f.path === path).flatMap((f) => f.hunks),
              isTest(path) ? contextRules.aroundTest : contextRules.around,
            ),
      };
    }),
    ...guidance.map((path) => ({ path, why: "repository guidance", text: body(path) })),
    ...[
      ...new Set(
        candidates.flatMap((paths) =>
          paths
            .filter((p) => {
              const size = body(p).length;
              return size >= 200 && size <= contextRules.exampleBytes;
            })
            .slice(0, contextRules.examples),
        ),
      ),
    ].map((path) => ({ path, why: "existing file next to a new one", text: body(path) })),
  ];
  const listings = folders.map((dir) => {
    const names = tree.paths
      .filter((p) => folder(p) === dir)
      .map((p) => p.slice(dir ? dir.length + 1 : 0));
    const rest = names.length - contextRules.listing;
    return {
      dir: dir || ".",
      names: names.sort().slice(0, contextRules.listing),
      more: Math.max(0, rest),
    };
  });
  return { shown, listings };
}
