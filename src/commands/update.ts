// `office update`: replaces this compiled `office` with a release from the tool's GitHub releases,
// read without a login. By default it takes the newest eligible release without waiting.
// --minimum-release-age sets a wait for this update; office.yaml's ages don't apply, since one
// executable serves several offices. Only --version can install an older release.
// The new executable is downloaded beside the old one, checked against the release's SHA256SUMS,
// run once to confirm it reports the release's version and commit, and only then renamed over the
// old one. It changes no office: each office picks it up with `office sync` and `office up`.
import { basename, dirname, join } from "node:path";

import { Console, Effect, FileSystem, Option, Result, Stream } from "effect";
import { CliError, Command, Flag } from "effect/cli";
import * as Digest from "effect/crypto/Digest";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { httpClient } from "../lib/http.ts";
import { plain, plainPromise } from "../lib/plain.ts";
import { Age, Version } from "../schema.ts";
import { OfficeError } from "../office.ts";
import { ageMs, type Release, releaseByTag, releases } from "../features/tools/releases.ts";
import { type Build, build, toolPath, toolRepository, version } from "../tool.ts";
import { compareVersions } from "../versions.ts";

/** The tags the release workflow publishes: the package version and the UTC time of the build. */
const releaseTag = /^\d+\.\d+\.\d+-\d{8}T\d{6}Z$/;

/** The executable a release publishes for this machine. */
const assetName = `office-${process.platform}-${process.arch}`;

const sumsName = "SHA256SUMS";

/** How long a download may take. */
const downloadTimeoutMs = 600_000;

/** How long the downloaded office may take to report its version. */
const versionTimeoutMs = 60_000;

/** What `office update` installs: a release's executable for this machine and its checksum file. */
export type Download = {
  tag: string;
  /** The 12-character commit the executable must report, when the release names its commit. */
  commit: string | undefined;
  name: string;
  binary: string;
  sums: string;
};

export type UpdateOptions = { check: boolean; age: string; version: string | undefined };

// Timers and cron scripts run this file, so they use the new `office` right away.
const nextSteps = `Offices still hold the previous office's plugins. In each office:
  office sync    refresh its copies of the tool's plugins, then commit them
  office up      restart with this office. It keeps the applied Executor version; only
                 office up --upgrade applies pending ones from office.yaml
  office check   confirm nothing drifted`;

function uploaded(release: Release, name: string) {
  return release.assets.find((asset) => asset.name === name && asset.state === "uploaded");
}

/** The download for `release`, or a clear failure when it publishes nothing for this machine. */
function downloadOf(release: Release): Result.Result<Download, OfficeError> {
  const binary = uploaded(release, assetName);
  const sums = uploaded(release, sumsName);

  if (binary === undefined) {
    const published = release.assets.filter((asset) => asset.name.startsWith("office-")).map((asset) => asset.name);

    return Result.fail(new OfficeError({ message: `release ${release.tag_name} has no ${assetName} for this machine (it publishes ${published.join(", ") || "no executables"}); build office from a checkout instead (see README.md)` }));
  }

  if (sums === undefined) return Result.fail(new OfficeError({ message: `release ${release.tag_name} has no ${sumsName}, so its ${assetName} can't be verified` }));

  const commit = /^[0-9a-f]{40}$/.test(release.target_commitish) ? release.target_commitish.slice(0, 12) : undefined;

  return Result.succeed({ tag: release.tag_name, commit, name: assetName, binary: binary.browser_download_url, sums: sums.browser_download_url });
}

/** What `office update` found among the releases, before comparing with this `office`. */
export type Selection = {
  /** The highest complete release at least the minimum age old. */
  chosen: Release | undefined;
  /** Complete releases too new for the age. */
  tooNew: string[];
  /** Releases with this machine's executable but no SHA256SUMS, which can't be verified. */
  incomplete: string[];
  /** The release version this `office` counts as; undefined for a local build no release can place. */
  baseline: string | undefined;
};

/**
 * Picks the highest office release that publishes this machine's executable and SHA256SUMS and is
 * at least `age` old. A local build has no release version, so it is placed by the newest release
 * built from its commit; a build of a commit no release has, or with uncommitted changes, gets no
 * baseline. Fails when no release publishes this machine's executable, or none can be verified.
 */
export function selectRelease(listed: readonly Release[], current: Build, age: string, now = Date.now()): Result.Result<Selection, OfficeError> {
  const office = listed.filter((release) => releaseTag.test(release.tag_name) && !release.draft && release.published_at !== null);

  if (office.length === 0) return Result.fail(new OfficeError({ message: `${toolRepository} has no published releases of office` }));

  office.sort((left, right) => compareVersions(right.tag_name, left.tag_name));

  const forMachine = office.filter((release) => uploaded(release, assetName) !== undefined);

  if (forMachine.length === 0) return Result.fail(new OfficeError({ message: `no release of office publishes ${assetName} for this machine; build office from a checkout instead (see README.md)` }));

  const complete = forMachine.filter((release) => uploaded(release, sumsName) !== undefined);
  const incomplete = forMachine.flatMap((release) => (uploaded(release, sumsName) === undefined ? [release.tag_name] : []));

  if (complete.length === 0) return Result.fail(new OfficeError({ message: `no release of office that publishes ${assetName} also publishes ${sumsName}, so none can be verified (${incomplete.join(", ")})` }));

  const cutoff = now - ageMs(age);
  const isOldEnough = (release: Release) => new Date(release.published_at ?? "").getTime() <= cutoff;
  const baseline = releaseTag.test(current.version) ? current.version : current.dirty ? undefined : office.find((release) => release.target_commitish.startsWith(current.commit))?.tag_name;

  return Result.succeed({
    chosen: complete.find(isOldEnough),
    tooNew: complete.flatMap((release) => (isOldEnough(release) ? [] : [release.tag_name])),
    incomplete,
    baseline,
  });
}

/** The newest eligible release (see selectRelease), when it is newer than this `office`. */
const newest = Effect.fnUntraced(function* (current: Build, age: string) {
  // The workflow keeps ten releases, but further pages are read so an old enough release is never missed.
  const listed = yield* plainPromise(() => releases(toolRepository, 10));
  const { chosen, tooNew, incomplete, baseline } = yield* Effect.fromResult(selectRelease(listed, current, age));

  if (incomplete.length > 0) yield* Console.log(`skipped, without ${sumsName}: ${incomplete.join(", ")}`);

  if (chosen === undefined) {
    yield* Console.log(`no release is at least ${age} old${tooNew.length > 0 ? `; newer: ${tooNew.join(", ")} (office update --version <release> installs one now)` : ""}`);

    return undefined;
  }

  yield* Console.log(`newest release at least ${age} old: ${chosen.tag_name}, published ${chosen.published_at}`);

  if (baseline === undefined) {
    const built = current.dirty ? `commit ${current.commit} with uncommitted changes` : `commit ${current.commit}, which no release was built from`;

    yield* Console.log(`this is a local build of ${built}, so office update can't tell whether ${chosen.tag_name} is newer; office update --version ${chosen.tag_name} installs it anyway`);

    return undefined;
  }

  const order = compareVersions(chosen.tag_name, baseline);

  if (order === 0) yield* Console.log(baseline === current.version ? "already current" : `already current: release ${baseline} was built from this commit`);
  else if (order < 0) yield* Console.log(`this office is newer than ${chosen.tag_name}; nothing to do`);

  return order > 0 ? yield* Effect.fromResult(downloadOf(chosen)) : undefined;
});

/** The release tagged `tag`, whatever its age, unless this `office` already is that release. */
const exact = Effect.fnUntraced(function* (current: Build, tag: string) {
  if (!releaseTag.test(tag)) return yield* new OfficeError({ message: `${tag} isn't an office release; releases are named like 0.1.0-20261116T163238Z` });

  const release = yield* plainPromise(() => releaseByTag(toolRepository, tag));

  if (release === undefined || release.draft || release.published_at === null) return yield* new OfficeError({ message: `${toolRepository} has no release ${tag}` });

  if (current.version === tag && !current.dirty) {
    yield* Console.log(`already running ${tag}`);

    return undefined;
  }

  if (releaseTag.test(current.version) && compareVersions(tag, current.version) < 0) yield* Console.log(`${tag} is older than this office's ${current.version}`);

  return yield* Effect.fromResult(downloadOf(release));
});

/** The SHA-256 `sums` lists for `name`, as `sha256sum` writes it. */
function listedHash(sums: string, name: string): string | undefined {
  for (const line of sums.split("\n")) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());

    if (match?.[2] === name) return match[1];
  }

  return undefined;
}

/** The bytes at `url`, following redirects; `what` names them in a failure. */
const fetchBytes = Effect.fnUntraced(function* (url: string, what: string) {
  const client = yield* HttpClient.HttpClient;

  return yield* Effect.gen(function* () {
    const response = yield* client.execute(HttpClientRequest.get(url, { headers: { "user-agent": "office" } }));

    if (response.status < 200 || response.status >= 300) return yield* new OfficeError({ message: `downloading ${what} answered HTTP ${response.status}` });

    return new Uint8Array(yield* response.arrayBuffer);
  }).pipe(
    Effect.catchTag("HttpClientError", (error) => Effect.fail(new OfficeError({ message: `couldn't download ${what}: ${"cause" in error.reason && error.reason.cause instanceof Error ? error.reason.cause.message.trim() : error.message}` }))),
    Effect.timeoutOrElse({ duration: downloadTimeoutMs, orElse: () => Effect.fail(new OfficeError({ message: `couldn't download ${what}: no answer within ${downloadTimeoutMs / 60_000} minutes` })) }),
  );
});

/** What `executable --version` printed, trimmed; fails with what went wrong when it doesn't run or exits unsuccessfully. */
const reportedVersion = Effect.fnUntraced(function* (executable: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make(executable, ["--version"], { detached: false, stdin: "ignore", stdout: "pipe", stderr: "pipe" });

  const [stdout, stderr, status] = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(command);

    return yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });
  })).pipe(
    Effect.mapError((error) => error.message),
    Effect.timeoutOrElse({ duration: versionTimeoutMs, orElse: () => Effect.fail(`no answer within ${versionTimeoutMs / 1000}s`) }),
  );

  if (status !== 0) return yield* Effect.fail(`exited ${status}${stderr.trim() === "" ? "" : `: ${stderr.trim()}`}`);

  return stdout.trim();
});

/**
 * Replaces `executable` with `download`: written to a hidden file beside it (the same filesystem,
 * so the final rename is atomic), checked against SHA256SUMS, run with --version, then renamed
 * over it. Any failure leaves `executable` as it was and removes the download.
 */
export const replaceExecutable = Effect.fn("update.replaceExecutable")(function* (executable: string, download: Download) {
  const fs = yield* FileSystem.FileSystem;
  const dir = dirname(executable);
  const unchanged = `${executable} is unchanged`;

  yield* fs.access(dir, { writable: true }).pipe(
    Effect.mapError(() => new OfficeError({ message: `can't write to ${dir}, so office update can't replace ${executable}. It never uses sudo: run it as the user who owns that folder, or install a release by hand (see README.md)` })),
  );

  const temporary = join(dir, `.${basename(executable)}.update-${process.pid}`);

  yield* Effect.gen(function* () {
    const expected = listedHash(new TextDecoder().decode(yield* fetchBytes(download.sums, `${download.tag}'s ${sumsName}`)), download.name);

    if (expected === undefined) return yield* new OfficeError({ message: `${download.tag}'s ${sumsName} lists no ${download.name}; ${unchanged}` });

    const bytes = yield* fetchBytes(download.binary, `${download.tag}'s ${download.name}`);
    const actual = yield* Digest.Digest.use((digest) => digest.digestHex(Digest.sha256, bytes)).pipe(Effect.provide(Digest.layerWebCrypto));

    if (actual !== expected) return yield* new OfficeError({ message: `the downloaded ${download.name} has SHA-256 ${actual}, but ${download.tag}'s ${sumsName} lists ${expected}; ${unchanged}` });

    yield* fs.writeFile(temporary, bytes, { mode: 0o755 }).pipe(Effect.mapError((error) => new OfficeError({ message: `${error.message}; ${unchanged}` })));

    const reported = yield* reportedVersion(temporary).pipe(Effect.mapError((reason) => new OfficeError({ message: `the downloaded office didn't run (${reason}); ${unchanged}` })));
    const identity = `office ${download.tag} (commit ${download.commit ?? ""}`;

    if (!(download.commit === undefined ? reported.startsWith(identity) : reported === `${identity})`)) {
      return yield* new OfficeError({ message: `the downloaded office reports "${reported}", not ${download.tag}${download.commit === undefined ? "" : ` at commit ${download.commit}`}; ${unchanged}` });
    }

    yield* fs.rename(temporary, executable).pipe(Effect.mapError((error) => new OfficeError({ message: `couldn't replace ${executable}: ${error.message}; ${unchanged}` })));
  }).pipe(Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)));
});

export const update = Effect.fn("update.run")(function* ({ check, age, version: wanted }: UpdateOptions) {
  if (!Bun.isStandaloneExecutable) {
    return yield* new OfficeError({ message: `this office runs from the checkout at ${toolPath("")} with Bun, so there is no executable to update. Update the checkout with git pull; pnpm run install-office builds an executable from it` });
  }

  const fs = yield* FileSystem.FileSystem;
  // The file itself, not a symlink to it: renaming over a link would replace the link with a copy.
  const executable = yield* fs.realPath(process.execPath).pipe(Effect.mapError((error) => new OfficeError({ message: error.message })));
  const current = yield* plain(() => build());

  yield* Console.log(`this office: ${yield* plain(() => version())}, at ${executable}`);

  const download = wanted === undefined ? yield* newest(current, age) : yield* exact(current, wanted);

  if (download === undefined) return;

  if (check) {
    // The command that would install it now; a later plain `office update` may pick another release.
    return yield* Console.log(wanted === undefined ? `office update --minimum-release-age ${age} would install ${download.tag}; office update --version ${download.tag} installs exactly that release` : `office update --version ${wanted} would install ${download.tag}`);
  }

  yield* replaceExecutable(executable, download);
  yield* Console.log(`installed office ${download.tag} at ${executable}\n\n${nextSteps}`);
});

// `office update`'s --version names a release; the global --version prints this one's.
export const updateCommand = Command.make(
  "update",
  {
    check: Flag.Boolean("check").pipe(Flag.withoutNegation, Flag.withDescription("only report the release it would install"), Flag.withDefault(false)),
    age: Flag.String("minimum-release-age").pipe(Flag.withMetavar("age"), Flag.withSchema(Age), Flag.withDescription("how old a release must be, such as 36h, 1d or 2w (0d by default)"), Flag.optional),
    release: Flag.String("version").pipe(Flag.withMetavar("release"), Flag.withSchema(Version), Flag.withDescription("install exactly this release, whatever its age"), Flag.optional),
  },
  ({ check, age, release }) => update({ check, age: Option.getOrElse(age, () => "0d"), version: Option.getOrUndefined(release) }).pipe(Effect.provide(httpClient)),
).pipe(
  Command.validate(({ age, release }) =>
    Option.isSome(age) && Option.isSome(release) ? Effect.fail(new CliError.ValidationError({ message: "--version installs that exact release, whatever its age, so it takes no --minimum-release-age" })) : Effect.void),
  Command.withDescription("replace this office executable with the newest eligible release (minimum age: 0d by default), or exactly <release>; --check only reports. Offices pick it up with office sync and office up; it never changes office.yaml's tools"),
  Command.withShortDescription("replace this office executable with the newest eligible release, or exactly one"),
);
