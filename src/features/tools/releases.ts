// Looks up the releases of the tools office.lock pins, on GitHub and (for Executor's image)
// its registry, without a login. Each tool's releases are filtered by tag to the line the office
// runs, aged against the office's minimum release age, and the highest version wins.
import { Clock, Effect } from "effect";

import { OfficeError } from "../../office.ts";
import type { PinnedTool } from "../../schema.ts";
import { compareVersions } from "../../versions.ts";
import type { Pin } from "../../versions.ts";
import { GitHubReleases } from "./github-releases.ts";
import type { Release } from "./github-releases.ts";

type Source = {
  repo: string;
  /** Matches the tags of the line the office runs; the first group is the version. */
  tag: RegExp;
  /** Executor marks its v2 releases as pre-releases; the others' pre-releases don't count. */
  prereleases: boolean;
  /** The linux-x64 release file whose digest GitHub reports and the lock records; Executor is an image instead. */
  asset: ((version: string) => string) | undefined;
};

const sources: Record<PinnedTool, Source> = {
  mise: { repo: "jdx/mise", tag: /^v(\d+\.\d+\.\d+)$/, prereleases: false, asset: (version) => `mise-v${version}-linux-x64` },
  executor: { repo: "UsefulSoftwareCo/executor", tag: /^executor@(2\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/, prereleases: true, asset: undefined },
};

const executorImage = "usefulsoftwareco/executor-selfhost";

/** A duration such as 36h, 1d or 2w in milliseconds. */
export function ageMs(age: string): number {
  const units = { h: 3_600_000, d: 86_400_000, w: 604_800_000 };
  const unit = age.at(-1);

  return Number(age.slice(0, -1)) * (unit === "h" ? units.h : unit === "w" ? units.w : units.d);
}

export type Candidate = { version: string; published: string; release: Release };

export type Lookup = {
  /** The highest version at least `age` old, or undefined when none is. */
  chosen: Candidate | undefined;
  /** Versions of the line too new for `age`. */
  tooNew: Array<string>;
  /** Tags of other lines the filter left out. */
  ignored: Array<string>;
};

/** The highest release of `tool`'s line that is at least `age` old now; with `cache`, GitHub's answers are revalidated there. */
export const newestRelease = Effect.fn("releases.newestRelease")(function* (tool: PinnedTool, age: string, cache?: string) {
  const listed = yield* (yield* GitHubReleases).releases(sources[tool].repo, { cache });

  return selectToolRelease(tool, listed, age, yield* Clock.currentTimeMillis);
});

/** The highest release of `tool`'s line in `listed` that is at least `age` old at `now` (milliseconds since the epoch). */
export function selectToolRelease(tool: PinnedTool, listed: ReadonlyArray<Release>, age: string, now: number): Lookup {
  const source = sources[tool];
  const cutoff = now - ageMs(age);
  const candidates: Array<Candidate> = [];
  const tooNew: Array<string> = [];
  const ignored: Array<string> = [];

  for (const release of listed) {
    const version = source.tag.exec(release.tag_name)?.[1];
    const published = Date.parse(release.published_at ?? "");

    if (version === undefined || release.draft || !Number.isFinite(published) || (release.prerelease && !source.prereleases)) {
      ignored.push(release.tag_name);
      continue;
    }

    if (published > cutoff) {
      tooNew.push(version);
    } else {
      candidates.push({ version, published: new Date(published).toISOString(), release });
    }
  }

  candidates.sort((left, right) => compareVersions(right.version, left.version));

  return { chosen: candidates[0], tooNew, ignored };
}

/**
 * The pin for a version: the digest GitHub reports for its linux-x64 release file, or Executor's
 * image digest. Fails when the release, its file or the image doesn't exist.
 */
export const pinFor = Effect.fn("releases.pinFor")(function* (tool: PinnedTool, version: string, release?: Release) {
  const source = sources[tool];
  const github = yield* GitHubReleases;

  if (source.asset === undefined) {
    const digest = yield* github.imageDigest(executorImage, version);

    if (digest === undefined) {
      return yield* new OfficeError({ message: `${executorImage}:${version} doesn't exist on ghcr.io` });
    }

    return { version, digest } satisfies Pin;
  }

  const found = release ?? (yield* github.releases(source.repo)).find((entry) => source.tag.exec(entry.tag_name)?.[1] === version);

  if (found === undefined) {
    return yield* new OfficeError({ message: `${source.repo} has no release ${version} among its newest hundred` });
  }

  const name = source.asset(version);
  const digest = found.assets.find((entry) => entry.name === name && entry.state === "uploaded")?.digest ?? undefined;

  if (digest === undefined) {
    return yield* new OfficeError({ message: `${source.repo} ${version} has no uploaded ${name} with a digest` });
  }

  return { version, digest } satisfies Pin;
});
