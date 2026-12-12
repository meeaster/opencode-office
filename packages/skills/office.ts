import { join } from "node:path";
import { Console, Effect, Option } from "effect";
import { Package, PackageError } from "@office/core/sdk";
import type { Entries, ExclusionUpdate, Failure, PackageInputs, Problem, SyncInputs, UpInputs } from "@office/core/sdk";
import { redactUrl } from "@office/core/sdk/redact-url";
import { bundleProblem, catalog, linkFolder, linkTarget, selection } from "./catalog.ts";
import { exists } from "./files.ts";
import { checkoutFolder, checkoutProblem, ensureCheckout, short } from "./git.ts";
import { skills } from "./handles.ts";
import { applyDelivery, deliveryProblems, lostLinks, ownedPaths, planDelivery, readReceipt } from "./links.ts";
import type { Delivery } from "./links.ts";
import { readiness, recordSynced, restore, syncedProblem, update } from "./lock.ts";
import { settingsSchema } from "./settings.ts";
import type { ResolvedSettings, SkillSettings } from "./settings.ts";

type ToolPostinstallFailed = UpInputs["toolPostinstallFailed"];

type UpdateExcluded = ExclusionUpdate["updateExcluded"];

/** Fetches each Git source's pinned commit that isn't here yet; one that is here is used offline. */
const fetchSources = Effect.fnUntraced(function* (office: string, settings: ResolvedSettings) {
  const lines: Array<string> = [];

  for (const source of settings.sources) {
    if ("repo" in source && (yield* ensureCheckout(office, source.repo, source.ref)).fetched) {
      lines.push(`fetched ${redactUrl(source.repo)} at ${short(source.ref)}`);
    }
  }

  return lines;
});

/** Checks even disabled Git offers so a pin stands only at a commit holding every named skill. */
const wantedSkills = Effect.fnUntraced(function* (office: string, settings: ResolvedSettings, entries: Entries, toolPostinstallFailed?: ToolPostinstallFailed) {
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

const prepare = Effect.fnUntraced(function* (office: string, settings: ResolvedSettings, entries: Entries, toolPostinstallFailed?: ToolPostinstallFailed) {
  const { wanted, notes, problems, unavailable, deferred } = yield* wantedSkills(office, settings, entries, toolPostinstallFailed);
  const receipt = yield* readReceipt(office);
  const deferredPaths = new Set(deferred.map(id => `${linkFolder}/${id}`));
  const plan = yield* planDelivery(office, wanted, receipt, deferredPaths);

  problems.push(...plan.problems);

  if (problems.length) {
    return yield* new PackageError({ message: `no skill delivery changed: ${problems.join("; ")}` });
  }
  const owned = [...wanted.keys(), ...[...deferredPaths].filter(path => receipt.copies.has(path))].sort();

  return { notes: [...notes, ...deferredNotes(unavailable, deferred)], receipt, changes: plan.changes, owned };
});

const requiredPins = Effect.fnUntraced(function* (office: string, declared: SkillSettings, synced: boolean) {
  const { active, pending, settings } = yield* restore(office, declared);
  const problem = readiness(pending) ?? (synced ? yield* syncedProblem(office, active) : undefined);

  if (problem) {
    return yield* new PackageError({ message: problem });
  }
  return { active, settings };
});

/** Sync fetches pinned checkouts; up reconciles the same deliveries using only local files. */
const deliver = Effect.fnUntraced(function* (office: string, declared: SkillSettings, entries: Entries, updateExcluded: UpdateExcluded, { exclude, toolPostinstallFailed }: { exclude?: SyncInputs["exclude"]; toolPostinstallFailed?: ToolPostinstallFailed }) {
  const { active, settings } = yield* requiredPins(office, declared, exclude === undefined);
  const released = yield* releaseLost(office, updateExcluded);

  return yield* reporting(released)(Effect.gen(function* () {
    const lines = [...released];

    if (exclude !== undefined) {
      lines.push(...yield* fetchSources(office, settings));
    } else {
      const problems: Array<string> = [];

      for (const source of settings.sources) {
        const problem = "repo" in source ? yield* checkoutProblem(office, source.repo, source.ref) : undefined;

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
      yield* recordSynced(office, active);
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
const list = Effect.fnUntraced(function* (office: string, declared: SkillSettings, entries: Entries) {
  const { pending, settings } = yield* restore(office, declared);
  const { offers, notes, unavailable, problems } = yield* catalog(office, settings, entries);
  const enabled = new Set(settings.enabled);
  const rowsToList = [
    ...offers,
    ...pending.flatMap(source => source.skills.map(skill => ({ id: skill.name, source: `${redactUrl(source.repo)} (${source.id}: unresolved)` }))),
  ];
  const byId = Map.groupBy(rowsToList, offer => offer.id);
  const unoffered = unavailable.length ? "enabled, deferred until package folders exist" : "enabled, offered by no source";

  for (const note of [...problems, ...notes, ...deferredNotes(unavailable)]) {
    yield* Console.error(note);
  }

  for (const source of settings.sources) {
    if ("repo" in source && !(yield* exists(join(office, checkoutFolder(source.repo, source.ref))))) {
      yield* Console.error(`${redactUrl(source.repo)} at ${short(source.ref)} isn't fetched yet; office sync fetches it`);
    }
  }

  const rows = rowsToList.map(offer => [offer.id, offer.source, `${enabled.has(offer.id) ? "enabled" : "available"}${(byId.get(offer.id)?.length ?? 0) > 1 ? ", conflicting" : ""}`]);

  for (const id of enabled) {
    if (!byId.has(id)) {
      rows.push([id, "-", unoffered]);
    }
  }

  rows.sort(([a, sa], [b, sb]) => a.localeCompare(b) || sa.localeCompare(sb));
  const widths = [0, 1].map(column => Math.max(0, ...rows.map(row => row[column].length)));

  return rows.map(([id, source, status]) => `${id.padEnd(widths[0])}  ${source.padEnd(widths[1])}  ${status}`).join("\n");
});

const resolve = ({ office, settings }: PackageInputs<SkillSettings>) => update(office.dir, settings);

const usage = (command: string) => new PackageError({ message: `usage: office ${command}` });

export default Package.define({
  settings: settingsSchema,
  commands: {
    "skills list": {
      summary: "List the standalone skills the office's sources offer: ID, source, and enabled or available",
      result: ({ office, settings, entries, args }) => (args.length ? Effect.fail(usage("skills list")) : list(office.dir, settings, entries)),
    },
    "skills update": {
      summary: "Resolve tracked Git skills into skills.lock; run office sync to deliver them",
      run: inputs => (inputs.args.length ? Effect.fail(usage("skills update")) : resolve(inputs)),
    },
  },
  resolve,
  requireResolved: ({ office, settings, phase }) => Effect.asVoid(requiredPins(office.dir, settings, phase !== "sync")),
  setup: ctx => ctx.registry(skills),
  up: inputs => deliver(inputs.office.dir, inputs.settings, inputs.entries, change => inputs.updateExcluded(change), { toolPostinstallFailed: owner => inputs.toolPostinstallFailed?.(owner) === true }),
  sync: inputs => deliver(inputs.office.dir, inputs.settings, inputs.entries, change => inputs.updateExcluded(change), { exclude: paths => inputs.exclude(paths) }),
  check: ({ office, settings: declared, entries }) => Effect.gen(function* () {
    const problems: Array<Problem> = [];
    const { active, pending, settings } = yield* restore(office.dir, declared);
    const problem = readiness(pending);

    if (problem) {
      return [{ level: "failed", message: problem }] satisfies Array<Problem>;
    }
    const drift = yield* syncedProblem(office.dir, active);

    if (drift) {
      problems.push({ level: "failed", message: drift });
    }
    const { wanted, problems: selected, unavailable, deferred } = yield* wantedSkills(office.dir, settings, entries);
    const plan = yield* planDelivery(office.dir, wanted, yield* readReceipt(office.dir), new Set(deferred.map(id => `${linkFolder}/${id}`)));

    for (const source of settings.sources) {
      const message = "repo" in source ? yield* checkoutProblem(office.dir, source.repo, source.ref) : undefined;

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
