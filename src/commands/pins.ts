// `office packages update`: move the pins of packages from other repositories along their `track`
// (a branch, or the highest stable SemVer tag matching a pattern), record each as a full commit SHA
// in office.yaml and apply it. It touches only packages: no clones, references or working repositories, and no
// sync. A package whose track can't be resolved, or whose copy can't be applied, keeps its pin.
// It also moves the office.lock commit of each untracked package whose ref is a tag or branch to
// where that ref points now, leaving office.yaml as it is.
import { Effect, Result } from "effect";
import { Command } from "effect/cli";
import type { ChildProcessSpawner } from "effect/process";
import { OfficeError, withScalar } from "../office.ts";
import type { Office } from "../office.ts";
import { failure, isFailure } from "../lib/change.ts";
import type { Change } from "../lib/change.ts";
import { fullCommit, sourceDifferences } from "../loader/sources/copies.ts";
import { requirePackageOwnership, resolvePackages } from "../loader/sources/selection.ts";
import type { Stage } from "../report/index.ts";
import { resolveRef, resolveTrack, short } from "../track.ts";
import type { Resolved } from "../track.ts";
import { publishPackages } from "../loader/publication/publish.ts";
import { readLockSection } from "../versions.ts";
import { commandOffice, OfficeFlag, VerboseFlag, withReporter } from "./invocation.ts";

type Resolution = ({ ok: true } & Resolved) | { ok: false; reason: string };

function resolve(repo: string, track: string, find: (repo: string, track: string) => Effect.Effect<Resolved, OfficeError, ChildProcessSpawner.ChildProcessSpawner> = resolveTrack) {
  return find(repo, track).pipe(
    Effect.map((found): Resolution => ({ ok: true, ...found })),
    Effect.catch(error => Effect.succeed<Resolution>({ ok: false, reason: error.message.trim() })),
  );
}

/** Report each result as it arrives, including failures that don't stop the remaining updates. */
class UpdateProgress {
  updated = 0;
  private failed = 0;

  constructor(private readonly stage: Stage) {}

  push(...lines: Array<Change>): Effect.Effect<void> {
    return Effect.forEach(lines, line => {
      if (!isFailure(line)) {
        return this.stage.note(line);
      }
      this.failed++;

      return this.stage.error(line.failure);
    }, { discard: true });
  }

  finish(): Effect.Effect<void, OfficeError> {
    if (this.failed > 0) {
      return Effect.andThen(this.stage.fail(`${this.updated} updated, ${this.failed} failed`), Effect.fail(new OfficeError({ message: "Fix the failures above and run the update again" })));
    }

    return this.stage.done(this.updated === 0 ? "nothing to update" : `${this.updated} updated`);
  }
}

/**
 * A package's move to another commit: a tracked package moves its ref in office.yaml (at `index`)
 * with its lock entry; an untracked ref moves only its lock entry.
 */
type PackageMove = { commit: string; via: string; name: string; previous: string } & ({ kind: "tracked"; index: number } | { kind: "locked" });

/**
 * Resolves each tracked package from another repository, copies it at the commit found and records
 * that commit as its ref, and each untracked tag or branch ref at the commit it names now, recorded
 * in office.lock only; then applies the packages as sync does, when any commit moved.
 */
export const updatePackages = Effect.fn("pins.updatePackages")(function* (loaded: Office, stage: Stage, { apply = true }: { apply?: boolean } = {}) {
  yield* requirePackageOwnership(loaded);
  const office = loaded;

  const pending: Array<PackageMove> = [];
  const lines = new UpdateProgress(stage);
  const tracked = office.packages.flatMap((entry, index) => (entry.source === undefined ? [] : [{ entry, index, source: entry.source }]));
  const remote = new Map((yield* resolvePackages(office)).packages.flatMap(item => item.kind === "remote" ? [[item.entry.name, item.dir]] : []));
  const lock = yield* readLockSection(office.dir, "packages");

  for (const { entry, index, source } of tracked) {
    if (source.track === undefined) {
      const dir = remote.get(entry.name);

      if (dir === undefined || fullCommit.test(source.ref)) {
        yield* lines.push(`package ${entry.name}: pinned at ${short(source.ref)} with no track, so left there`);

        continue;
      }

      // The commit the lock holds while its entry matches. Without one, the entry is published
      // even when the installed copy is already at the ref's commit, which it is then reused from.
      const held = lock.get(entry.name);
      const current = held && !sourceDifferences(held, source).length ? held.commit : undefined;

      yield* stage.detail(`checking ${entry.name} (${source.ref})`);

      const found = yield* resolve(source.repo, source.ref, resolveRef);

      if (!found.ok) {
        yield* lines.push(failure(`FAILED package ${entry.name}: ${found.reason}; lock left at ${current === undefined ? "(none)" : short(current)}`));

        continue;
      }

      if (current === found.commit) {
        yield* lines.push(`package ${entry.name}: ${source.ref} still at ${short(found.commit)} (${found.via})`);

        continue;
      }

      pending.push({ kind: "locked", commit: found.commit, via: found.via, name: entry.name, previous: current ?? "(none)" });

      continue;
    }

    yield* stage.detail(`checking ${entry.name} (${source.track})`);

    const found = yield* resolve(source.repo, source.track);

    if (!found.ok) {
      yield* lines.push(failure(`FAILED package ${entry.name}: ${found.reason}; pin left at ${short(source.ref)}`));

      continue;
    }

    if (source.ref === found.commit) {
      yield* lines.push(`package ${entry.name}: already at ${short(found.commit)} (${found.via})`);

      continue;
    }

    pending.push({ kind: "tracked", index, commit: found.commit, via: found.via, name: entry.name, previous: source.ref });
  }

  let batch = pending;

  while (batch.length) {
    const pins = new Map(batch.flatMap(pin => pin.kind === "tracked" ? [[pin.name, pin.commit]] : []));
    const commits = new Map(batch.flatMap(pin => pin.kind === "locked" ? [[pin.name, pin.commit]] : []));

    const packages = office.packages.map(entry => {
      const ref = pins.get(entry.name);

      return entry.source && ref ? { ...entry, source: { ...entry.source, ref } } : entry;
    });

    yield* stage.detail("applying packages");

    const current = batch;

    const result = yield* publishPackages({ ...office, packages }, true, {
      apply, names: current.map(pin => pin.name), commits,
      yaml: text => current.reduce<Result.Result<string, string>>((yaml, pin) => pin.kind === "tracked" ? Result.flatMap(yaml, edited => withScalar(edited, ["packages", pin.index, "ref"], pin.commit)) : yaml, Result.succeed(text)),
    });

    const moved = (pin: (typeof batch)[number]) => pin.kind === "locked"
      ? `package ${pin.name}: locked ${short(pin.previous)} → ${pin.commit} (${pin.via}; office.yaml unchanged)`
      : `package ${pin.name}: pinned ${short(pin.previous)} → ${pin.commit} (${pin.via})`;

    if (result.published) {
      lines.updated = batch.length;
      yield* lines.push(...batch.map(moved), ...result.lines);
      break;
    } else {
      const reason = result.lines.filter(isFailure).map(change => change.failure).join("; ");
      const implicated = batch.filter(pin => result.rejected?.includes(pin.name));
      const refused = implicated.length ? implicated : batch;
      yield* lines.push(...refused.map(pin => failure(`FAILED package ${pin.name}: found ${short(pin.commit)} (${pin.via}), but ${reason}; ${pin.kind === "locked" ? "lock" : "pin"} left at ${short(pin.previous)}`)));
      batch = batch.filter(pin => !refused.includes(pin));
    }
  }

  if (tracked.length === 0) {
    yield* lines.push("office.yaml lists no packages from other repositories to update");
  }
  yield* lines.finish();
});

const updateCommand = Command.make("update", {}, () => Effect.gen(function* () {
  const office = yield* commandOffice;

  yield* withReporter("packages update", office, reporter => Effect.gen(function* () {
    yield* updatePackages(office, yield* reporter.stage("Remote packages", { key: "packages" }));
    yield* reporter.finish([]);
  }), { verbose: yield* VerboseFlag });
})).pipe(
  Command.withDescription("move each package from another repository with a track to the newest commit of its branch, or of its highest stable SemVer tag matching a pattern such as v2.*, and record the commit as its ref; move the office.lock commit of each untracked tag or branch ref to where it points now, then apply them as sync does. It syncs nothing else, and office sync applies pins without moving them"),
  Command.withShortDescription("move tracked packages to their newest commit and untracked tag or branch refs' office.lock commits, then apply them"),
);

export const packagesCommand = Command.make("packages").pipe(
  Command.withDescription("the office's packages"),
  Command.withSubcommands([updateCommand]),
  Command.withGlobalFlags([OfficeFlag, VerboseFlag]),
);
