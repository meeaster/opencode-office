import { Effect, FileSystem, Schema } from "effect";
import { CliError, Command, Flag } from "effect/cli";
import type { ChildProcessSpawner } from "effect/process";
import { join, relative } from "node:path";
import { redactUrl } from "../../sdk/redact-url.ts";
import { publishProject } from "./publication.ts";
import { clonePluginStreamed, existingPluginDestination, isClone, PluginCheckoutProblem, pluginCheckoutVerified, refreshCloneStreamed, verifiedHead } from "../git.ts";
import { clones } from "../layout.ts";
import type { Clone } from "../layout.ts";
import { cloneTarget, placeLink, requirePluginDestination, stagingFolder } from "../features/opencode/delivery.ts";
import { cloneFolder, entry as entryAt, pluginFolder } from "../features/opencode/ownership.ts";
import { OfficeError } from "../office.ts";
import type { Office } from "../office.ts";
import type { Stage } from "../report/index.ts";
import { failure, isFailure } from "../lib/change.ts";
import type { Change } from "../lib/change.ts";
import { commandProject, OfficeFlag, VerboseFlag, withReporter } from "./invocation.ts";

/** What lstat says about `path`, or undefined when nothing is there. */
const lstatIfAny = (path: string) => Effect.gen(function* () {
  return yield* (yield* FileSystem.FileSystem).lstat(path);
}).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message.trim() : String(error);
}

// A clone's failure, whatever it is, a defect included, is that clone's FAILED line.
const anyFailure = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, R> => effect.pipe(Effect.catchDefect(defect => Effect.fail(defect)));

const fetchSlots = 8;
const cloneSlots = 4;

/** Check both the working tree being updated and the effective fetch URL; the Git functions that clone and fetch call it back between their steps. */
const requirePluginCheckout = Effect.fnUntraced(function* (office: Office, dir: string, url: string) {
  yield* requirePluginDestination(office);

  // Refused without quoting raw Git URLs or credentials.
  if (!(yield* pluginCheckoutVerified(dir, url))) {
    return yield* new PluginCheckoutProblem({ message: "cannot verify plugin checkout origin and directory; left unchanged" });
  }
});

type LinkClaim = {
  /** Office's link to this clone was already there. */
  linked: boolean;
  /** The link made for a present checkout. */
  notes: Array<string>;
};

/**
 * Readies `.opencode/plugins/<name>` for a clone: free, or already Office's link to it. Anything
 * else there is the office's own and is refused. Succeeds with whether the link was there, and what it linked.
 */
const claimPluginLink = Effect.fnUntraced(function* (office: Office, clone: Clone) {
  const at = `${pluginFolder}/${clone.name}`;
  const existing = yield* entryAt(office, clone.name);

  if (!existing) {
    // A present, verified checkout is linked before fetching: a fetch that fails (offline, auth)
    // must not leave it unlinked, and OpenCode then keeps loading it. A first clone is linked after
    // publication instead (linkClone).
    if (!(yield* isClone(clone.dir)) || !(yield* verifiedCheckout(office, clone.dir, clone.url))) {
      return { linked: false, notes: [] } satisfies LinkClaim;
    }

    return { linked: true, notes: yield* linkPresent(office, clone) } satisfies LinkClaim;
  }

  if (existing.office && !existing.copied && existing.target === cloneTarget(clone.name)) {
    return { linked: true, notes: [] } satisfies LinkClaim;
  }

  if (existing.office) {
    return yield* new PluginCheckoutProblem({ message: `${at} holds a package's plugin; a package and a plugins: entry can't share a name, so rename one of them` });
  }

  return yield* new PluginCheckoutProblem({ message: `${at} is the office's own, kept; move it aside or rename the plugins: entry` });
});

/** Whether `dir` is provably this plugin's checkout, with a commit. */
function verifiedCheckout(office: Office, dir: string, url: string) {
  return requirePluginCheckout(office, dir, url).pipe(
    Effect.andThen(verifiedHead(dir)),
    Effect.map(head => head !== undefined),
    Effect.orElseSucceed(() => false),
  );
}

/** Links an existing checkout where nothing is at `.opencode/plugins/<name>`. */
const linkPresent = Effect.fnUntraced(function* (office: Office, clone: Clone) {
  const at = `${pluginFolder}/${clone.name}`;

  yield* placeLink(office, join(office.dir, at), cloneTarget(clone.name));

  return [`linked ${at}`];
});

/**
 * Links `.opencode/plugins/<name>` to the clone, after it is published: OpenCode doesn't notice a
 * checkout that appears behind an existing link, so a link that was there first is made again.
 */
const linkClone = Effect.fnUntraced(function* (office: Office, clone: Clone, remake: boolean) {
  const at = `${pluginFolder}/${clone.name}`;
  const target = cloneTarget(clone.name);
  const existing = yield* entryAt(office, clone.name);

  if (existing && !(existing.office && !existing.copied && existing.target === target)) {
    return yield* new PluginCheckoutProblem({ message: `${at} changed during delivery; kept, and the clone is not linked` });
  }

  if (existing && !remake) {
    return [];
  }
  yield* placeLink(office, join(office.dir, at), target, existing ? target : undefined);

  return [`${existing ? "relinked" : "linked"} ${at}`];
});

const syncPlugin = Effect.fnUntraced(function* (office: Office, clone: Clone, present: boolean, linked: boolean) {
  const fs = yield* FileSystem.FileSystem;

  yield* requirePluginDestination(office);

  if ((yield* isClone(clone.dir)) !== present) {
    return yield* new OfficeError({ message: "plugin checkout changed; retry sync" });
  }
  const verify = () => requirePluginCheckout(office, clone.dir, clone.url);

  const result = yield* Effect.gen(function* () {
    if (!present) {
      // Even an empty folder is the owner's: publication would replace it and its metadata.
      if (yield* lstatIfAny(clone.dir)) {
        return yield* new PluginCheckoutProblem({ message: existingPluginDestination });
      }

      // Staging shares the filesystem of .office/plugins/, so publication is one rename.
      const staging = join(office.dir, stagingFolder);
      yield* fs.makeDirectory(staging, { recursive: true });

      return yield* clonePluginStreamed(clone.url, clone.ref, clone.dir, staging, verify);
    }

    yield* verify().pipe(Effect.catchTag("PluginCheckoutProblem", error => Effect.fail(
      // Such as a withdrawn clone whose name is selected again with another repository.
      new PluginCheckoutProblem({ message: `${error.message}. If ${cloneFolder}/${clone.name} is an earlier checkout of another repository, move it aside (or remove it) and sync again` }),
    )));

    // A checkout with no commit (such as one a failed clone left) would be filled in place, where
    // OpenCode already looks. Refuse it before fetching rather than adopt it.
    if (!(yield* verifiedHead(clone.dir))) {
      return yield* new PluginCheckoutProblem({ message: `existing plugin checkout has no commit; left unchanged. Move it aside so office sync can clone a fresh copy, then sync again. If an interrupted first sync left it, see "Recovering an interrupted first clone" in docs/opencode-sources.md` });
    }

    return yield* refreshCloneStreamed(clone.ref, clone.dir, {}, verify);
  }).pipe(
    anyFailure,
    // Raw Git output (including verbose progress) can contain credentialed URLs.
    Effect.catch(error => Effect.fail(Schema.is(PluginCheckoutProblem)(error) ? error : new OfficeError({ message: "plugin Git operation failed; check the checkout, configured repository and ref" }))),
  );

  return { result, notes: yield* linkClone(office, clone, linked && result === "cloned") };
});

/**
 * Clones and updates the office's plugin clones, each reported as a part of `stage` as it runs.
 * Returns one line per change, in office.ts's order, with a FAILED line for each that failed.
 */
export const syncClones = Effect.fn("sync.syncClones")(function* (office: Office, stage: Stage) {
  const work = clones(office);
  const lines: Array<Array<Change>> = work.map(() => []);

  // A clone's result shows as its part; other changes it makes show as notes.
  const noted = (index: number, notes: Array<string>) => {
    lines[index].push(...notes);

    return Effect.forEach(notes, note => stage.note(note), { discard: true });
  };

  if (work.length === 0) {
    return { changes: [], parts: 0 };
  }

  yield* stage.detail(`cloning and updating ${work.length} ${work.length === 1 ? "source" : "sources"}, up to ${fetchSlots} at a time (${cloneSlots} new clones)`);
  yield* stage.expect(work.length);

  type Job = Effect.Effect<void, never, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>;

  const updates: Array<Job> = [];
  const missing: Array<Job> = [];

  for (const [index, clone] of work.entries()) {
    const where = relative(office.dir, clone.dir);

    const failed = (message: string) => {
      const safe = redactUrl(message);

      lines[index].push(failure(`FAILED ${clone.kind} ${where}: ${safe}`));

      return safe;
    };

    yield* Effect.gen(function* () {
      yield* requirePluginDestination(office);

      if ((yield* lstatIfAny(clone.dir))?.type === "SymbolicLink") {
        return yield* new OfficeError({ message: "existing symlink kept; move it aside yourself before cloning here" });
      }
      const claim = yield* claimPluginLink(office, clone);

      yield* noted(index, claim.notes);

      const present = yield* isClone(clone.dir);

      (present ? updates : missing).push(Effect.gen(function* () {
        const part = yield* stage.part(where, present ? "updating" : "cloning");

        yield* Effect.gen(function* () {
          const { result, notes } = yield* syncPlugin(office, clone, present, claim.linked);

          yield* part.done(result);

          if (result !== "current") {
            lines[index].push(`${result} ${clone.kind} ${where}`);
          }
          yield* noted(index, notes);
        }).pipe(anyFailure, Effect.catch(error => part.fail(failed(messageOf(error)))));
      }));
    }).pipe(anyFailure, Effect.catch(error => Effect.flatMap(stage.part(where, "checking"), part => part.fail(failed(messageOf(error))))));
  }

  // Half the workers may start new clones. All eight can drain existing-repo fetches.
  yield* Effect.forEach(Array.from({ length: fetchSlots }, (_, slot) => slot), slot => Effect.gen(function* () {
    for (;;) {
      const job = (slot < cloneSlots ? missing.shift() : undefined) ?? updates.shift();

      if (!job) {
        return;
      }
      yield* job;
    }
  }), { concurrency: fetchSlots, discard: true });

  return { changes: lines.flat(), parts: work.length };
});

/** One line for a stage's result from sync's lines: what it cloned and updated, and how many other changes. */
export function summarize(changes: Array<Change>): string {
  const count = (pattern: RegExp) => changes.filter((line) => !isFailure(line) && pattern.test(line)).length;
  const failed = changes.filter(isFailure).length;
  const cloned = count(/^cloned plugin /);
  const updated = count(/^updated plugin /);
  const other = changes.length - failed - cloned - updated;

  const parts = [
    cloned > 0 ? `${cloned} cloned` : "",
    updated > 0 ? `${updated} updated` : "",
    other > 0 ? `${other} other ${other === 1 ? "change" : "changes"}` : "",
    failed > 0 ? `${failed} failed` : "",
  ].filter(Boolean);

  return parts.length === 0 ? "already in sync" : parts.join(", ");
}

/** A sync stage's end: its summary, or a failure when any change failed. */
export const finishSync = Effect.fnUntraced(function* (stage: Stage, changes: Array<Change>) {
  const summary = summarize(changes);

  if (changes.some(isFailure)) {
    yield* stage.fail(summary);

    return yield* new OfficeError({ message: "Fix the sync failures above and run the command again" });
  }

  yield* stage.done(summary);
});

const scopeFlag = (name: string, description: string) => Flag.Boolean(name).pipe(Flag.withoutNegation, Flag.withDescription(description), Flag.withDefault(false));

export const syncCommand = Command.make(
  "sync",
  {
    packages: scopeFlag("packages", "apply packages without refreshing plugin clones or running full-sync work such as updating references"),
    releaseMachine: scopeFlag("release-machine", "only remove every file the office wrote on this machine, and its consent"),
  },
  ({ packages, releaseMachine: release }) => Effect.gen(function* () {
    if (release) {
      return yield* new OfficeError({ message: "Use the launcher to release this machine" });
    }
    const desired = yield* commandProject;
    const { office } = desired;
    const verbose = yield* VerboseFlag;

    yield* withReporter("sync", office, reporter => Effect.gen(function* () {
      const stage = yield* (packages ? reporter.stage("Packages", { key: "packages" }) : reporter.stage("Repositories and packages", { key: "repos" }));
      const changes = yield* publishProject(desired, desired.fingerprintBefore, {
        packagesOnly: packages, verbose, stage, refreshClones: syncClones(office, stage).pipe(Effect.map(result => result.changes)),
      });
      yield* finishSync(stage, changes);
      yield* reporter.finish([]);
    }), { verbose });
  }),
).pipe(
  Command.validate(({ packages, releaseMachine: release }) =>
    packages && release ? Effect.fail(new CliError.ValidationError({ message: "--packages and --release-machine each choose what sync does: give one at most" })) : Effect.void),
  Command.withDescription("install, restore and apply packages (their sync functions, such as the skills package's deliveries, and full-sync work, such as the references and repos packages' checkouts), clone and update plugin clones, link the office's tools into mise's global conf.d, deliver package plugins and install panels on the desktop app's machine"),
  Command.withShortDescription("install, restore and apply packages, run their full-sync work, and deliver their plugins and panels"),
  Command.withGlobalFlags([OfficeFlag, VerboseFlag]),
);
