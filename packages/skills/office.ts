import { join } from "node:path";
import { Console, Effect, Option } from "effect";
import { Package, PackageError } from "@office/sdk";
import type { CommandInputs, Entries, ExclusionUpdate, Failure, Problem, SyncInputs, UpInputs } from "@office/sdk";
import { redactUrl } from "@office/sdk/redact-url";
import { bundleProblem, catalog, linkFolder, linkTarget, selection } from "./catalog.ts";
import { exists } from "./files.ts";
import { checkoutFolder, checkoutProblem, comparison, ensureCheckout, resolveTrack, short } from "./git.ts";
import { skills } from "./handles.ts";
import { applyDelivery, copyExcludePath, deliveryProblems, lostLinks, ownedPaths, planDelivery, readReceipt } from "./links.ts";
import type { Delivery } from "./links.ts";
import { isGit, settingsSchema } from "./settings.ts";
import type { SkillSettings } from "./settings.ts";

type ToolPostinstallFailed = UpInputs["toolPostinstallFailed"];

type UpdateExcluded = ExclusionUpdate["updateExcluded"];

type ReplaceSetting = CommandInputs<SkillSettings>["replaceSetting"];

/** Fetches each Git source's pinned commit that isn't here yet; one that is here is used offline. */
const fetchSources = Effect.fnUntraced(function* (office: string, settings: SkillSettings) {
  const lines: Array<string> = [];

  for (const source of settings.sources) {
    if (isGit(source) && (yield* ensureCheckout(office, source.repo, source.ref)).fetched) {
      lines.push(`fetched ${redactUrl(source.repo)} at ${short(source.ref)}`);
    }
  }

  return lines;
});

/** Checks even disabled Git offers so a pin stands only at a commit holding every named skill. */
const wantedSkills = Effect.fnUntraced(function* (office: string, settings: SkillSettings, entries: Entries, toolPostinstallFailed?: ToolPostinstallFailed) {
  const { offers, notes, unavailable, problems: declared } = yield* catalog(office, settings, entries, toolPostinstallFailed);
  const { enabled, problems, deferred } = selection(settings, offers, unavailable.length > 0);

  problems.unshift(...declared);

  const chosen = new Set(enabled.values());
  const wanted = new Map<string, Delivery>();

  for (const offer of offers) {
    if (!offer.git && !chosen.has(offer)) {
      continue;
    }
    const problem = yield* bundleProblem(office, offer);

    if (problem !== undefined) {
      problems.push(problem);
    } else if (chosen.has(offer)) {
      const delivery = offer.copy
        ? { kind: "copy", source: join(office, offer.bundle), label: offer.source } as const
        : { kind: "link", target: linkTarget(offer), label: offer.source } as const;

      wanted.set(`${linkFolder}/${offer.id}`, delivery);
    }
  }

  return { wanted, notes, problems, unavailable, deferred };
});

function deferredNotes(unavailable: ReadonlyArray<string>, deferred: ReadonlyArray<string> = []): Array<string> {
  if (!unavailable.length) {
    return [];
  }

  const folders = unavailable.join("; ");

  return [deferred.length ? `enabled skills ${deferred.join(", ")} are deferred: ${folders}` : folders];
}

/**
 * Releases the exclusions of recorded links that are no longer the package's, so Git shows what
 * the owner put there even when a fetch or a plan then fails. Succeeds with what changed.
 */
const releaseLost = Effect.fnUntraced(function* (office: string, updateExcluded: UpdateExcluded) {
  // Nothing an unreadable receipt records is proven; planning reads it again and stops, naming it.
  const receipt = yield* Effect.option(readReceipt(office));

  if (Option.isNone(receipt)) {
    return [];
  }
  const lost = yield* lostLinks(office, receipt.value);

  return lost.length ? yield* updateExcluded({ remove: lost }) : [];
});

/** `effect`, with `released` added to the message of its failure. */
const reporting = (released: ReadonlyArray<string>) => <A, R>(effect: Effect.Effect<A, Failure, R>): Effect.Effect<A, Failure, R> => {
  if (!released.length) {
    return effect;
  }

  return Effect.mapError(effect, error => new PackageError({ message: `${error.message}; ${released.join("; ")}` }));
};

const prepare = Effect.fnUntraced(function* (office: string, settings: SkillSettings, entries: Entries, toolPostinstallFailed?: ToolPostinstallFailed) {
  const { wanted, notes, problems, unavailable, deferred } = yield* wantedSkills(office, settings, entries, toolPostinstallFailed);
  const receipt = yield* readReceipt(office);
  const deferredPaths = new Set(deferred.map(id => `${linkFolder}/${id}`));
  const plan = yield* planDelivery(office, wanted, receipt, deferredPaths);

  problems.push(...plan.problems);

  if (problems.length) {
    return yield* new PackageError({ message: `no skill delivery changed: ${problems.join("; ")}` });
  }
  const copying = new Map<string, string>();

  for (const change of plan.changes) {
    if (change.kind === "copy") {
      copying.set(change.path, yield* copyExcludePath(office, change.path));
    }
  }

  const owned = [...wanted.keys(), ...[...deferredPaths].filter(path => receipt.copies.has(path))].sort();

  return { notes: [...notes, ...deferredNotes(unavailable, deferred)], receipt, changes: plan.changes, owned, copying };
});

/** Sync fetches pinned checkouts; up reconciles the same deliveries using only local files. */
const deliver = Effect.fnUntraced(function* (office: string, settings: SkillSettings, entries: Entries, updateExcluded: UpdateExcluded, { exclude, toolPostinstallFailed }: { exclude?: SyncInputs["exclude"]; toolPostinstallFailed?: ToolPostinstallFailed }) {
  const released = yield* releaseLost(office, updateExcluded);

  return yield* reporting(released)(Effect.gen(function* () {
    const lines = [...released];

    if (exclude !== undefined) {
      lines.push(...yield* fetchSources(office, settings));
    } else {
      const problems: Array<string> = [];

      for (const source of settings.sources) {
        const problem = isGit(source) ? yield* checkoutProblem(office, source.repo, source.ref) : undefined;

        if (problem !== undefined) {
          problems.push(problem);
        }
      }

      if (problems.length) {
        return yield* new PackageError({ message: `no skill delivery changed: ${problems.join("; ")}` });
      }
    }

    const { notes, receipt, changes, owned } = yield* prepare(office, settings, entries, toolPostinstallFailed);

    lines.push(...notes, ...yield* applyDelivery(office, changes, receipt, path => updateExcluded({ add: [path] }), exclude === undefined));

    if (exclude !== undefined) {
      yield* exclude(owned);
    } else {
      const gone = ownedPaths(receipt).filter(path => !owned.includes(path));

      if (gone.length) {
        lines.push(...yield* updateExcluded({ remove: gone }));
      }
    }

    return lines;
  }));
});

/** `office skills list`: one row per offer, ID, source and status, sorted; diagnostics go to standard error. */
const list = Effect.fnUntraced(function* (office: string, settings: SkillSettings, entries: Entries) {
  const { offers, notes, unavailable, problems } = yield* catalog(office, settings, entries);
  const enabled = new Set(settings.enabled);
  const byId = Map.groupBy(offers, offer => offer.id);
  const unoffered = unavailable.length ? "enabled, deferred until package folders exist" : "enabled, offered by no source";

  for (const note of [...problems, ...notes, ...deferredNotes(unavailable)]) {
    yield* Console.error(note);
  }

  for (const source of settings.sources) {
    if (isGit(source) && !(yield* exists(join(office, checkoutFolder(source.repo, source.ref))))) {
      yield* Console.error(`${redactUrl(source.repo)} at ${short(source.ref)} isn't fetched yet; office sync fetches it`);
    }
  }

  const rows = offers.map(offer => [offer.id, offer.source, `${enabled.has(offer.id) ? "enabled" : "available"}${(byId.get(offer.id)?.length ?? 0) > 1 ? ", conflicting" : ""}`]);

  for (const id of enabled) {
    if (!byId.has(id)) {
      rows.push([id, "-", unoffered]);
    }
  }

  rows.sort(([a, sa], [b, sb]) => a.localeCompare(b) || sa.localeCompare(sb));
  const widths = [0, 1].map(column => Math.max(0, ...rows.map(row => row[column].length)));

  return rows.map(([id, source, status]) => `${id.padEnd(widths[0])}  ${source.padEnd(widths[1])}  ${status}`).join("\n");
});

const moveTracks = Effect.fnUntraced(function* (office: string, start: SkillSettings, entries: Entries, replaceSetting: ReplaceSetting, updateExcluded: UpdateExcluded) {
  let settings = start;
  let notes: ReadonlyArray<string> = [];
  const sources = settings.sources.flatMap((source, index) => (isGit(source) ? [{ source, index }] : []));

  if (sources.length === 0) {
    yield* Console.log("no Git skill sources to update");
  }

  for (const { source, index } of sources) {
    const names = source.skills.map(skill => skill.name).join(", ");
    const label = redactUrl(source.repo);

    if (source.track === undefined) {
      yield* Console.log(`${label}: pinned at ${short(source.ref)} with no track, so left there`);
      continue;
    }

    const unchanged = `pin left at ${short(source.ref)} and its skills unchanged`;
    const found = yield* resolveTrack(source.repo, source.track).pipe(Effect.mapError(error => new PackageError({ message: `${label}: ${error.message}; pin left at ${short(source.ref)}` })));

    if (found.commit === source.ref) {
      yield* Console.log(`${label}: already at ${short(found.commit)} (${found.via})`);
      continue;
    }

    yield* ensureCheckout(office, source.repo, found.commit);
    const candidate = { ...settings, sources: settings.sources.map((each, at) => (at === index ? { ...source, ref: found.commit } : each)) };
    const prepared = yield* prepare(office, candidate, entries).pipe(Effect.mapError(error => new PackageError({ message: `${label} at ${short(found.commit)} (${found.via}): ${error.message}; ${unchanged}` })));
    const excluded = new Set(prepared.owned.map(path => prepared.copying.get(path) ?? path));

    for (const line of yield* updateExcluded({ add: [...excluded] })) {
      yield* Console.log(line);
    }
    settings = yield* replaceSetting(["sources", index, "ref"], found.commit);
    const compare = comparison(source.repo, source.ref, found.commit);

    yield* Console.log(`${label}: pinned ${short(source.ref)} → ${found.commit} (${found.via}); skills ${names}${compare === undefined ? "" : `; changes: ${compare}`}`);

    for (const line of yield* applyDelivery(office, prepared.changes, prepared.receipt, path => excluded.has(path) ? Effect.succeed([]) : updateExcluded({ add: [path] }))) {
      yield* Console.log(line);
    }
    const gone = ownedPaths(prepared.receipt).filter(path => !prepared.owned.includes(path));

    if (gone.length) {
      for (const line of yield* updateExcluded({ remove: gone })) {
        yield* Console.log(line);
      }
    }
    ({ notes } = prepared);
  }

  for (const note of notes) {
    yield* Console.log(note);
  }
});

/**
 * `office skills update`: checks each Git pin's candidate and deliveries before moving the pin.
 */
const update = Effect.fnUntraced(function* (office: string, start: SkillSettings, entries: Entries, replaceSetting: ReplaceSetting, updateExcluded: UpdateExcluded) {
  const released = yield* releaseLost(office, updateExcluded);

  for (const line of released) {
    yield* Console.log(line);
  }
  yield* reporting(released)(moveTracks(office, start, entries, replaceSetting, updateExcluded));
});

const usage = (command: string) => new PackageError({ message: `usage: office ${command}` });

export default Package.define({
  settings: settingsSchema,
  commands: {
    "skills list": {
      summary: "List the standalone skills the office's sources offer: ID, source, and enabled or available",
      result: ({ office, settings, entries, args }) => (args.length ? Effect.fail(usage("skills list")) : list(office.dir, settings, entries)),
    },
    "skills update": {
      summary: "Move each tracked Git skill source to where it points now and copy its enabled skills",
      run: inputs => (inputs.args.length ? Effect.fail(usage("skills update")) : update(inputs.office.dir, inputs.settings, inputs.entries, (path, value) => inputs.replaceSetting(path, value), change => inputs.updateExcluded(change))),
    },
  },
  setup: ctx => ctx.registry(skills),
  up: inputs => deliver(inputs.office.dir, inputs.settings, inputs.entries, change => inputs.updateExcluded(change), { toolPostinstallFailed: owner => inputs.toolPostinstallFailed?.(owner) === true }),
  sync: inputs => deliver(inputs.office.dir, inputs.settings, inputs.entries, change => inputs.updateExcluded(change), { exclude: paths => inputs.exclude(paths) }),
  check: ({ office, settings, entries }) => Effect.gen(function* () {
    const problems: Array<Problem> = [];
    const { wanted, problems: selected, unavailable, deferred } = yield* wantedSkills(office.dir, settings, entries);
    const plan = yield* planDelivery(office.dir, wanted, yield* readReceipt(office.dir), new Set(deferred.map(id => `${linkFolder}/${id}`)));

    for (const source of settings.sources) {
      const message = isGit(source) ? yield* checkoutProblem(office.dir, source.repo, source.ref) : undefined;

      if (message !== undefined) {
        problems.push({ level: "failed", message });
      }
    }

    for (const message of [...selected, ...plan.problems]) {
      problems.push({ level: "failed", message });
    }

    for (const message of deferredNotes(unavailable, deferred)) {
      problems.push({ level: deferred.length ? "failed" : "warning", message });
    }

    problems.push(...deliveryProblems(plan.changes));

    return problems;
  }),
});
