import { asked, version } from "./builds.ts";
import { modelLabel } from "./model-name.ts";
import { InputError, list, object, text } from "./parse.ts";
import type { RunSnapshot } from "./audit.ts";
import type { Answers } from "./types.ts";

export type Version = { models: Array<string>; basis: "recorded" | "date" };
type Item = { model: string; version: Version | undefined };

const base = (model: string) => model.split("#")[0];
export const isAlias = (model: string) => /^claude-agent\/[a-z]+$/.test(base(model));
// Versions compare by number: 5.10 is newer than 5.6.
export const byVersion = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

/** What an alias meant before its answers were recorded. The library owner keeps this list. */
export function parseModelHistory(value: unknown) {
  return list(value, (v) => {
    const row = object(v, "alias name validUntil");
    const alias = text(row.alias, "alias");
    const name = text(row.name, "model name");
    const validUntil = Date.parse(text(row.validUntil, "validUntil"));
    if (!isAlias(alias) || !asked(alias, name) || !Number.isFinite(validUntil)) {
      throw new InputError(
        "Expected a Claude alias, a version of it and the time it was valid until",
      );
    }
    return { alias, name, validUntil };
  }).sort((a, b) => a.validUntil - b.validUntil);
}
export function inferVersion(
  history: ReturnType<typeof parseModelHistory>,
  model: string,
  at: number,
) {
  return history.find((h) => h.alias === base(model) && at <= h.validUntil)?.name;
}

/** A recorded answer always beats the date. */
export function versionOf({ answered, inferred }: Answers): Version | undefined {
  const models = [...new Set(answered?.answered.map((a) => version(a.model)))].sort(byVersion);
  return models.length
    ? { models, basis: "recorded" }
    : inferred
      ? { models: [inferred], basis: "date" }
      : undefined;
}

const versionLabel = (models: ReadonlyArray<string>) =>
  models.map((m) => modelLabel(m).displayName).join(" + ");
/** Shows a Claude alias as the versions that answered. Other models keep the name requested. */
export function versionNames(items: Iterable<Item>) {
  const found = new Map<string, { models: Set<string>; unknown: boolean }>();
  for (const { model, version: v } of items) {
    if (!isAlias(model)) {
      continue;
    }
    for (const key of new Set([model, base(model)])) {
      const entry = found.get(key) ?? { models: new Set(), unknown: false };
      v?.models.forEach((m) => entry.models.add(m));
      entry.unknown ||= !v;
      found.set(key, entry);
    }
  }
  const label = (model: string | null) => {
    const plain = modelLabel(model);
    const entry = model === null ? undefined : found.get(model);
    return entry?.models.size
      ? {
          ...plain,
          displayName:
            versionLabel([...entry.models].sort(byVersion)) +
            (entry.unknown ? " + unknown version" : ""),
        }
      : plain;
  };
  const name = (model: string) => {
    const { displayName, effort } = label(model);
    return `${displayName} · ${effort}`;
  };
  return { label, name, identity: (model: string) => ({ model, displayName: name(model) }) };
}
export type VersionNames = ReturnType<typeof versionNames>;

export const reviewerNames = (runs: ReadonlyArray<Pick<RunSnapshot, "spec" | "trials">>) =>
  versionNames(runs.flatMap(reviewItems));
export const judgeNames = (runs: ReadonlyArray<Pick<RunSnapshot, "grades" | "pairs">>) =>
  versionNames(runs.flatMap(voteItems));
/** For a view that pools a model's work as reviewer and judge across runs. */
export const allNames = (runs: ReadonlyArray<RunSnapshot>) =>
  versionNames(runs.flatMap((r) => [...reviewItems(r), ...voteItems(r)]));
function reviewItems({ spec, trials }: Pick<RunSnapshot, "spec" | "trials">) {
  const models = new Map(spec.variants.map((v) => [v.id, v.model]));
  return trials.flatMap((t): Array<Item> => {
    const model = models.get(t.variantId);
    return model && t.outcome.status === "completed" ? [{ model, version: versionOf(t) }] : [];
  });
}
function voteItems({ grades, pairs = [] }: Pick<RunSnapshot, "grades" | "pairs">) {
  return [...grades, ...pairs].flatMap((g): Array<Item> =>
    g.status === "completed" ? [{ model: g.judge.model, version: versionOf(g) }] : [],
  );
}

type Review = { model: string; trial: Answers & { createdAt?: number | null } };
/**
 * An alias can move to a new version between reviews. Only the newest one that
 * answered speaks for the model. A review of unknown version still counts, unless
 * it predates the newest version's first review and so may be an earlier one.
 */
export function splitVersions<T extends Review>(rows: ReadonlyArray<T>) {
  const single = (r: T) => {
    const models = versionOf(r.trial)?.models ?? [];
    return models.length === 1 && asked(r.model, models[0]) ? models[0] : undefined;
  };
  const current = new Map(
    [...Map.groupBy(rows, (r) => base(r.model))].map(([model, group]) => {
      const newest = group
        .flatMap((r) => single(r) ?? [])
        .sort(byVersion)
        .at(-1);
      const since = Math.min(
        ...group.filter((r) => single(r) === newest).map((r) => r.trial.createdAt ?? 0),
      );
      return [model, { newest, since }];
    }),
  );
  const counts = (r: T) => {
    if (!isAlias(r.model)) {
      return true;
    }
    const { newest, since } = current.get(base(r.model)) ?? {};
    if (versionOf(r.trial)) {
      return newest !== undefined && single(r) === newest;
    }
    return newest === undefined || (r.trial.createdAt ?? 0) >= (since ?? 0);
  };
  return { rows: rows.filter(counts), older: rows.filter((r) => !counts(r)) };
}

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
/** Plain statements about versions for one question, and the reviews that stopped counting. */
export function versionReport<T extends Review & { votes: ReadonlyArray<unknown> }>(
  rows: ReadonlyArray<T>,
  older: ReadonlyArray<T>,
  votes: ReadonlyArray<Item>,
  link: (row: T) => string,
  pairs: ReadonlyArray<{ status: string; unblind: Record<string, string> }>,
) {
  const reviews = rows.map((r): Item => ({ model: r.model, version: versionOf(r.trial) }));
  const olderVersions = [
    ...Map.groupBy(older, (r) =>
      JSON.stringify([base(r.model), versionOf(r.trial)?.models ?? []]),
    ).values(),
  ].map((group) => {
    const [first] = group;
    const models = versionOf(first.trial)?.models ?? [];
    const alias = modelLabel(first.model).displayName;
    const links = new Set(group.map(link));
    return {
      model: base(first.model),
      displayName: models.length ? versionLabel(models) : `${alias}, version unknown`,
      reviews: group.length,
      scores: group.reduce((n, r) => n + r.votes.length, 0),
      pairVotes: pairs.filter(
        (p) => p.status === "completed" && Object.values(p.unblind).some((k) => links.has(k)),
      ).length,
      reviewIds: [...links],
    };
  });
  const statements = (items: ReadonlyArray<Item>, unit: string) =>
    [
      ...Map.groupBy(
        items.filter((i) => isAlias(i.model)),
        (i) => base(i.model),
      ),
    ].flatMap(([model, group]) => {
      const unknown = group.filter((i) => !i.version).length;
      const dated = Map.groupBy(
        group.filter((i) => i.version?.basis === "date"),
        (i) => versionLabel(i.version?.models ?? []),
      );
      return [
        ...[...dated].map(
          ([name, found]) =>
            `${name} is inferred from the date for ${plural(found.length, unit)}. The records don't say which version answered.`,
        ),
        ...(unknown
          ? [
              `${plural(unknown, unit)} by ${modelLabel(model).displayName} count${unknown === 1 ? "s" : ""}, but the version that answered is unknown.`,
            ]
          : []),
      ];
    });
  const names = versionNames(reviews);
  return {
    olderVersions,
    versionNotes: [
      ...olderVersions.map((o) => {
        const now = names.label(o.model).displayName;
        const alias = modelLabel(o.model).displayName;
        return `${now === alias ? "" : `${now} now answers for ${alias}. `}Not counted: ${plural(o.reviews, "review")} by ${o.displayName}, with ${plural(o.scores, "score")} and ${plural(o.pairVotes, "pair vote")} on ${o.reviews === 1 ? "it" : "them"}.`;
      }),
      ...statements(reviews, "review"),
      ...statements(votes, "judge vote"),
    ],
  };
}
