// `office sync`: makes the office's folders match office.yaml and the tool. It clones and updates
// references and plugin clones, installs, updates, restores and removes packages,
// runs their `sync` functions (and, in a full sync that applied the set whole, their `fullSync`
// items, src/loader/lifecycle/full-sync.ts), writes packages' mise setup into .office/mise/
// (src/features/mise-integration/delivery.ts) and, once the user agreed the office may manage its
// machine, links it and machine.toml into mise's global conf.d
// (src/features/machine/owned-files.ts), links the server plugins packages register and installs their panels on the
// desktop app's machine. Office's plugin links are recognized by their target
// (src/features/opencode/ownership.ts) and kept out of commits through the repository's info/exclude,
// with the paths packages' sync functions exclude. It never rewrites AGENTS.md, other hand-written
// content or an existing app; what packages write in the office is their own `sync` functions' work.
import { Console, Effect, FileSystem } from "effect";
import { CliError, Command, Flag } from "effect/cli";
import { lstatSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { prepareReferenceRefresh } from "../../packages/references/tasks/refresh.ts";
import { redactUrl } from "../../sdk/redact-url.ts";
import { claudeFiles } from "../features/claude/claude.ts";
import { appliedReferences } from "../features/references/applied-references.ts";
import { publishPackages } from "../loader/publication/publish.ts";
import { fullSyncStep } from "../loader/lifecycle/full-sync.ts";
import { openCheckoutLease } from "../checkout-lease.ts";
import { clonePluginStreamed, existingPluginDestination, git, isClone, PluginCheckoutProblem, referenceGit, referenceOriginProblem, refreshCloneStreamed, verifiedHead } from "../git.ts";
import { type Clone, clones } from "../layout.ts";
import { cloneTarget, placeLink, requirePluginDestination, stagingFolder } from "../features/opencode/delivery.ts";
import { cloneFolder, entry as entryAt, pluginFolder } from "../features/opencode/ownership.ts";
import { type Office, OfficeError } from "../office.ts";
import { silentStage, type Stage } from "../report/index.ts";
import { requirePackageOwnership } from "../loader/sources/selection.ts";
import { toolFiles, toolPath, writeToolFile } from "../tool.ts";
import { requireKnownLockKeys } from "../versions.ts";
import { changeText, failure, isFailure, type Change } from "../lib/change.ts";
import { excludePlumbing } from "../exclude-plumbing.ts";
import { plain, plainPromise } from "../lib/plain.ts";
import { releaseMachine } from "./compose.ts";
import { commandOffice, exitStatus, OfficeFlag, VerboseFlag, withReporter } from "./invocation.ts";

function fill(text: string, values: Record<string, string>): string {
  let result = text;

  for (const [key, value] of Object.entries(values)) result = result.replaceAll(`__${key}__`, value);

  return result;
}

/** Whether `path` exists, as existsSync answers: an error reading it reads as no. */
const exists = (path: string) => Effect.gen(function* () {
  return yield* (yield* FileSystem.FileSystem).exists(path);
}).pipe(Effect.orElseSucceed(() => false));

/** What lstat says about `path`, or undefined when nothing is there. */
const lstatIfAny = (path: string) => Effect.gen(function* () {
  return yield* (yield* FileSystem.FileSystem).lstat(path);
}).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message.trim() : String(error);
}

// Plain Git code throws PluginCheckoutProblem and Node's errors, which plain() keeps as defects: a
// clone's failure, whatever it is, is that clone's FAILED line, as it was.
const anyFailure = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, R> => effect.pipe(Effect.catchDefect(defect => Effect.fail(defect)));

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * Copies a tool template folder (such as "template/office"), filling placeholders in file names and
 * contents. Existing files are kept, and so are template paths (after filling) that `include`
 * rejects.
 */
export const copyTemplate = Effect.fn("sync.copyTemplate")(function* (from: string, to: string, values: Record<string, string>, include: (path: string) => boolean = () => true) {
  const fs = yield* FileSystem.FileSystem;
  const written: string[] = [];

  for (const file of yield* plain(() => toolFiles(from))) {
    const path = fill(file, values);
    const target = join(to, path);

    if ((yield* exists(target)) || !include(path)) continue;

    // Decoded keeping a byte-order mark, as readFileSync's "utf8" did: the copy is the template's text.
    const text = utf8.decode(yield* fs.readFile(toolPath(`${from}/${file}`)).pipe(Effect.mapError(error => new OfficeError({ message: error.message }))));

    yield* plain(() => writeToolFile(target, fill(text, values)));
    written.push(target);
  }

  return written;
});

const fetchSlots = 8;
const cloneSlots = 4;

/**
 * Check both the working tree being updated and the effective fetch URL. Plain, since the plain Git
 * functions that clone and fetch call it back between their steps.
 */
function requirePluginCheckout(office: Office, dir: string, url: string) {
  requirePluginDestination(office);
  const metadata = join(dir, ".git");
  const info = lstatSync(metadata, { throwIfNoEntry: false });

  try {
    if (info?.isDirectory() && !referenceOriginProblem(dir, url) &&
      realpathSync(git(["rev-parse", "--show-toplevel"], dir)) === realpathSync(dir) &&
      realpathSync(git(["rev-parse", "--absolute-git-dir"], dir)) === realpathSync(metadata) &&
      git(["remote", "get-url", "--all", "origin"], dir) === git(["config", "--local", "--get", "remote.origin.url"], dir)
    ) return;
  } catch { /* Refuse without quoting raw Git URLs or credentials. */ }

  throw new PluginCheckoutProblem("cannot verify plugin checkout origin and directory; left unchanged");
}

type LinkClaim = {
  /** Office's link to this clone was already there. */
  linked: boolean;
  /** The link made for a present checkout. */
  notes: string[];
};

/**
 * Readies `.opencode/plugins/<name>` for a clone: free, or already Office's link to it. Anything
 * else there is the office's own and is refused. Succeeds with whether the link was there, and what it linked.
 */
const claimPluginLink = Effect.fnUntraced(function* (office: Office, clone: Clone) {
  const at = `${pluginFolder}/${clone.name}`;
  const existing = yield* plain(() => entryAt(office, clone.name));

  if (!existing) {
    // A present, verified checkout is linked before fetching: a fetch that fails (offline, auth)
    // must not leave it unlinked, and OpenCode then keeps loading it. A first clone is linked after
    // publication instead (linkClone).
    if (!(yield* plain(() => isClone(clone.dir))) || !(yield* verifiedCheckout(office, clone.dir, clone.url))) return { linked: false, notes: [] } satisfies LinkClaim;

    return { linked: true, notes: yield* linkPresent(office, clone) } satisfies LinkClaim;
  }

  if (existing.office && !existing.copied && existing.target === cloneTarget(clone.name)) return { linked: true, notes: [] } satisfies LinkClaim;

  if (existing.office) return yield* Effect.fail(new PluginCheckoutProblem(`${at} holds a package's plugin; a package and a plugins: entry can't share a name, so rename one of them`));

  return yield* Effect.fail(new PluginCheckoutProblem(`${at} is the office's own, kept; move it aside or rename the plugins: entry`));
});

/** Whether `dir` is provably this plugin's checkout, with a commit. */
function verifiedCheckout(office: Office, dir: string, url: string) {
  return anyFailure(plain(() => requirePluginCheckout(office, dir, url)).pipe(
    Effect.andThen(plain(() => verifiedHead(dir))),
    Effect.map(head => head !== undefined),
  )).pipe(Effect.orElseSucceed(() => false));
}

/** Links an existing checkout where nothing is at `.opencode/plugins/<name>`. */
const linkPresent = Effect.fnUntraced(function* (office: Office, clone: Clone) {
  const at = `${pluginFolder}/${clone.name}`;

  yield* plain(() => placeLink(office, join(office.dir, at), cloneTarget(clone.name)));

  return [`linked ${at}`];
});

/**
 * Links `.opencode/plugins/<name>` to the clone, after it is published: OpenCode doesn't notice a
 * checkout that appears behind an existing link, so a link that was there first is made again.
 */
const linkClone = Effect.fnUntraced(function* (office: Office, clone: Clone, remake: boolean) {
  const at = `${pluginFolder}/${clone.name}`;
  const target = cloneTarget(clone.name);
  const existing = yield* plain(() => entryAt(office, clone.name));

  if (existing && !(existing.office && !existing.copied && existing.target === target)) return yield* Effect.fail(new PluginCheckoutProblem(`${at} changed during delivery; kept, and the clone is not linked`));

  if (existing && !remake) return [];
  yield* plain(() => placeLink(office, join(office.dir, at), target, existing ? target : undefined));

  return [`${existing ? "relinked" : "linked"} ${at}`];
});

const syncPlugin = Effect.fnUntraced(function* (office: Office, clone: Clone, present: boolean, linked: boolean) {
  const fs = yield* FileSystem.FileSystem;

  yield* plain(() => requirePluginDestination(office));

  if ((yield* plain(() => isClone(clone.dir))) !== present) return yield* new OfficeError({ message: "plugin checkout changed; retry sync" });
  const verify = () => requirePluginCheckout(office, clone.dir, clone.url);

  const result = yield* Effect.gen(function* () {
    if (!present) {
      // Even an empty folder is the owner's: publication would replace it and its metadata.
      if (yield* lstatIfAny(clone.dir)) return yield* Effect.fail(new PluginCheckoutProblem(existingPluginDestination));

      // Staging shares the filesystem of .office/plugins/, so publication is one rename.
      const staging = join(office.dir, stagingFolder);
      yield* fs.makeDirectory(staging, { recursive: true });

      return yield* plainPromise(() => clonePluginStreamed(clone.url, clone.ref, clone.dir, staging, verify));
    }

    yield* anyFailure(plain(verify)).pipe(Effect.catch(error => Effect.fail(error instanceof PluginCheckoutProblem
      // Such as a withdrawn clone whose name is selected again with another repository.
      ? new PluginCheckoutProblem(`${error.message}. If ${cloneFolder}/${clone.name} is an earlier checkout of another repository, move it aside (or remove it) and sync again`)
      : error)));

    // A checkout with no commit (such as one a failed clone left) would be filled in place, where
    // OpenCode already looks. Refuse it before fetching rather than adopt it.
    if (!(yield* plain(() => verifiedHead(clone.dir)))) return yield* Effect.fail(new PluginCheckoutProblem(`existing plugin checkout has no commit; left unchanged. Move it aside so office sync can clone a fresh copy, then sync again. If an interrupted first sync left it, see "Recovering an interrupted first clone" in docs/opencode-sources.md`));

    return yield* plainPromise(() => refreshCloneStreamed(clone.ref, clone.dir, {}, verify));
  }).pipe(
    anyFailure,
    // Raw Git output (including verbose progress) can contain credentialed URLs.
    Effect.catch(error => Effect.fail(error instanceof PluginCheckoutProblem ? error : new OfficeError({ message: "plugin Git operation failed; check the checkout, configured repository and ref" }))),
  );

  return { result, notes: yield* linkClone(office, clone, linked && result === "cloned") };
});

/**
 * Clones and updates the office's references and plugin clones, each reported
 * as a part of `stage` as it runs. Returns one line per change, in office.yaml's
 * order, with a FAILED line for each that failed.
 */
const syncClones = Effect.fnUntraced(function* (office: Office, scope: "references" | "others" | "all", stage: Stage, verbose: boolean) {
  const references = scope === "others" ? undefined : yield* plain(() => appliedReferences(office.dir, office));

  if (references && !references.ok) {
    const errors = references.errors.map(error => failure(`FAILED ${error}`));

    for (const error of errors) stage.error(changeText(error));

    return { changes: errors, parts: 0 };
  }

  const work = (yield* plain(() => clones(office, references?.value ?? []))).filter((clone) => scope !== "references" || clone.kind === "reference");
  const lines: Change[][] = work.map(() => []);

  // A clone's result shows as its part; other changes it makes show as notes.
  const noted = (index: number, notes: string[]) => {
    for (const note of notes) stage.note(note);
    lines[index].push(...notes);
  };

  if (work.length === 0) return { changes: [], parts: 0 };

  stage.detail(`cloning and updating ${work.length} ${work.length === 1 ? "source" : "sources"}, up to ${fetchSlots} at a time (${cloneSlots} new clones)`);
  stage.expect(work.length);

  type Job = Effect.Effect<void, never, FileSystem.FileSystem>;

  const updates: Job[] = [];
  const missing: Job[] = [];

  for (const [index, clone] of work.entries()) {
    const where = relative(office.dir, clone.dir);

    const failed = (message: string) => {
      const safe = redactUrl(message);

      lines[index].push(failure(`FAILED ${clone.kind} ${where}: ${safe}`));

      return safe;
    };

    yield* Effect.gen(function* () {
      let claim: LinkClaim = { linked: false, notes: [] };

      if (clone.kind === "plugin") {
        yield* plain(() => requirePluginDestination(office));

        if ((yield* lstatIfAny(clone.dir))?.type === "SymbolicLink") return yield* new OfficeError({ message: "existing symlink kept; move it aside yourself before cloning here" });
        claim = yield* claimPluginLink(office, clone);
        noted(index, claim.notes);
      }

      const present = yield* plain(() => isClone(clone.dir));

      (present ? updates : missing).push(Effect.gen(function* () {
        const part = stage.part(where, present ? "updating" : "cloning");
        const options = { line: (text: string) => part.output(redactUrl(text)), verbose };

        yield* Effect.gen(function* () {
          let result;
          let notes: string[] = [];

          if (clone.kind === "reference") {
            // One lease for the whole checkout, fetch included: a second refresh runs no Git on it.
            result = yield* Effect.scoped(Effect.gen(function* () {
              const lease = yield* Effect.acquireRelease(plain(() => openCheckoutLease(office.dir, clone.name)), lease => Effect.sync(() => lease[Symbol.dispose]()));

              yield* plain(() => lease.acquire());
              const checkout = yield* plain(() => referenceGit(clone, lease.fd));

              return yield* plainPromise(() => prepareReferenceRefresh(present, checkout)(options));
            }));
          } else ({ result, notes } = yield* syncPlugin(office, clone, present, claim.linked));
          part.done(result);

          if (result !== "current") lines[index].push(`${result} ${clone.kind} ${where}`);
          noted(index, notes);
        }).pipe(anyFailure, Effect.catch(error => Effect.sync(() => part.fail(failed(messageOf(error))))));
      }));
    }).pipe(anyFailure, Effect.catch(error => Effect.sync(() => stage.part(where, "checking").fail(failed(messageOf(error))))));
  }

  // Half the workers may start new clones. All eight can drain existing-repo fetches.
  yield* Effect.forEach(Array.from({ length: fetchSlots }, (_, slot) => slot), slot => Effect.gen(function* () {
    for (;;) {
      const job = (slot < cloneSlots ? missing.shift() : undefined) ?? updates.shift();

      if (!job) return;
      yield* job;
    }
  }), { concurrency: fetchSlots, discard: true });

  return { changes: lines.flat(), parts: work.length };
});

/** One line for a stage's result from sync's lines: what it cloned and updated, and how many other changes. */
export function summarize(changes: Change[]): string {
  const count = (pattern: RegExp) => changes.filter((line) => !isFailure(line) && pattern.test(line)).length;
  const failed = changes.filter(isFailure).length;
  // Clone lines name a kind: reference or plugin.
  const cloned = count(/^cloned (reference|plugin) /);
  const updated = count(/^updated (reference|plugin) /);
  const other = changes.length - failed - cloned - updated;

  const parts = [
    cloned > 0 ? `${cloned} cloned` : "",
    updated > 0 ? `${updated} updated` : "",
    other > 0 ? `${other} other ${other === 1 ? "change" : "changes"}` : "",
    failed > 0 ? `${failed} failed` : "",
  ].filter(Boolean);

  return parts.length === 0 ? "already in sync" : parts.join(", ");
}

type SyncOptions = {
  scope?: "all" | "references" | "packages";
  /** Where the sync reports as it goes: each clone as a part, then each change line. */
  stage?: Stage;
  /** Ask git for its progress, for a verbose plain run. */
  verbose?: boolean;
};

/**
 * Runs the sync and succeeds with one line per change, each also reported to `stage` as it happens
 * (clones as parts, a failure as an error, the rest as notes).
 */
export const sync = Effect.fn("sync.sync")(function* (loaded: Office, { scope = "all", stage = silentStage, verbose = false }: SyncOptions = {}) {
  const office = loaded;
  const reported: Change[] = [];

  // Every line reported except the clones', which their parts already showed.
  const changes = {
    push(...lines: Change[]) {
      for (const line of lines) {
        reported.push(line);

        if (isFailure(line)) stage.error(line.failure);
        else stage.note(line);
      }
    },
  };

  // Before anything is written: a key office.lock holds that office doesn't know stops the sync.
  if (scope !== "references") yield* plain(() => requireKnownLockKeys(office.dir));

  if (scope !== "references") yield* plain(() => requirePackageOwnership(office));

  if (scope === "packages") {
    yield* syncPackages(office, changes);

    return reported;
  }

  if (scope === "references") return (yield* syncClones(office, "references", stage, verbose)).changes;

  yield* plain(() => requirePluginDestination(office));
  stage.detail("installing packages");

  // info/exclude is written once, after the clones, and only from a package set that was applied
  // whole. References are cloned only once this sync recorded the ones it resolved. A package's
  // sync function that threw stops the sync here.
  const applied = yield* syncPackages(office, changes, false);

  if (applied.stopped) {
    if (applied.stopped === "plugins" && applied.recorded) reported.push(...(yield* syncClones(office, "references", stage, verbose)).changes);

    return reported;
  }

  const cloned = yield* syncClones(office, applied.recorded ? "all" : "others", stage, verbose);

  reported.push(...cloned.changes);

  // Only after this sync's own admission and application succeeded, every package loaded and no step failed.
  if (applied.selection !== undefined) {
    const selection = applied.selection;

    reported.push(...yield* plainPromise(() => fullSyncStep(office, selection, stage, cloned.parts, verbose)));
  } else stage.note("no package's full-sync work ran: this sync didn't apply the package set whole without a failure");
  changes.push(...yield* plain(() => claudeFiles(office.dir, true)));

  if (applied.committed) {
    const committed = applied.committed;

    changes.push(...yield* plain(() => excludePlumbing(office, committed, applied.excluded)));
  }

  return reported;
});

/**
 * Installs, updates, restores and removes the office's packages at the refs office.yaml pins, then
 * applies them: settings, packages' sync functions, their mise tools (linked machine-wide where the
 * office manages the machine), plugins and desktop panels. `office sync` and `office packages
 * update` both apply packages this way. A rejected candidate applies nothing. Each change goes to
 * `changes`. Succeeds with whether sync recorded the references it resolved, whether a package's
 * sync function stopped the sync, and, when the set was applied whole, the committed folders.
 */
const syncPackages = Effect.fnUntraced(function* (office: Office, changes: { push: (...lines: Change[]) => void }, exclude = true) {
  yield* plain(() => requirePluginDestination(office));
  const result = yield* plainPromise(() => publishPackages(office, exclude));

  changes.push(...result.lines);

  const selection = result.lines.some(isFailure) ? undefined : result.applied;

  return { recorded: result.recorded === true, stopped: result.stopped, committed: result.committed, excluded: result.excluded ?? [], selection };
});

/** A sync stage's end: its summary, or a failure when any change failed. */
export const finishSync = Effect.fnUntraced(function* (stage: Stage, changes: Change[]) {
  const summary = summarize(changes);

  if (changes.some(isFailure)) {
    stage.fail(summary);

    return yield* new OfficeError({ message: "Fix the sync failures above and run the command again" });
  }

  stage.done(summary);
});

const scopeFlag = (name: string, description: string) => Flag.Boolean(name).pipe(Flag.withoutNegation, Flag.withDescription(description), Flag.withDefault(false));

export const syncCommand = Command.make(
  "sync",
  {
    packages: scopeFlag("packages", "apply packages at their declared pins without refreshing references or separately declared plugin clones, or running packages' full-sync work. Each package's package.json names its definition (office.definition)"),
    references: scopeFlag("references", "only clone and update references"),
    releaseMachine: scopeFlag("release-machine", "only remove every file the office wrote on this machine, and its consent"),
  },
  ({ packages, references, releaseMachine: release }) => Effect.gen(function* () {
    const office = yield* commandOffice;

    if (release) {
      const changes = yield* releaseMachine(office);

      for (const line of changes) yield* Console.log(changeText(line));

      if (changes.length === 0) yield* Console.log("already in sync");

      if (changes.some(isFailure)) yield* exitStatus(1);

      return;
    }

    const verbose = yield* VerboseFlag;

    yield* withReporter("sync", office, reporter => Effect.gen(function* () {
      const stage = packages ? reporter.stage("Packages", { key: "packages" }) : reporter.stage("Repositories and packages", { key: "repos" });
      const changes = yield* sync(office, { scope: packages ? "packages" : references ? "references" : "all", stage, verbose });
      yield* finishSync(stage, changes);
      reporter.finish([]);
    }), { verbose });
  }),
).pipe(
  Command.validate(({ packages, references, releaseMachine: release }) =>
    [packages, references, release].filter(Boolean).length > 1 ? Effect.fail(new CliError.ValidationError({ message: "--packages, --references and --release-machine each choose what sync does: give one at most" })) : Effect.void),
  Command.withDescription("clone and update references, install, restore and apply packages (their sync functions, such as the skills package's deliveries, and full-sync work, such as the repos package's checkouts), link the office's tools into mise's global conf.d, deliver package plugins and install panels on the desktop app's machine"),
  Command.withShortDescription("clone and update references, install, restore and apply packages, and deliver their plugins and panels"),
  Command.withGlobalFlags([OfficeFlag, VerboseFlag]),
);
