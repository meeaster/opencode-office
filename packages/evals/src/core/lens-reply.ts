import { InputError, list, object, text } from "./parse.ts";

export const maxProblems = 3;
export const cantTell = "can't tell";
export const likelihoods = ["likely", "occasional", "rare"] as const;
const longest = 1200;
// Anything quicker is lost in the time it takes to start a program.
const fastest = 250;
const slowest = 60_000;

export type AskedLens = { id: string; needsProblem: boolean };
export type Asked = {
  labels: ReadonlyArray<string>;
  lenses: ReadonlyArray<AskedLens>;
  /** Files each build changed. A problem has to be in one of them. */
  changed: Readonly<Record<string, ReadonlyArray<string>>>;
};
export type Cite = { in: string; path: string; quote: string };
export type Quotes = (cite: Cite) => boolean;
export type Shows = { output: string } | { slowerThanMs: number; size: string };

/** Run `read` and say where in the reply it failed, so a judge can fix it. */
function at<T>(where: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    const message = Error.isError(error) ? error.message : String(error);
    throw new InputError(/^\S+: /.test(message) ? `${where}.${message}` : `${where}: ${message}`);
  }
}
function visible(value: unknown, name: string) {
  const body = text(value, name).trim();
  if (!/[\p{L}\p{N}]/u.test(body)) {
    throw new InputError(`Expected a visible ${name}`);
  }
  if (body.length > longest) {
    throw new InputError(`Expected at most ${longest} characters of ${name}`);
  }
  return body;
}
function exactly(value: unknown, keys: ReadonlyArray<string>) {
  const row = object(value, keys.join(" "));
  const missing = keys.filter((k) => !Object.hasOwn(row, k));
  if (missing.length) {
    throw new InputError(`Missing ${missing.join(", ")}`);
  }
  return row;
}
export const plainPath = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[^\0\n']+$/;
function path(value: unknown) {
  const found = text(value, "path").replace(/^\.\//, "");
  if (!plainPath.test(found)) {
    throw new InputError("Expected a file path relative to the build folder");
  }
  return found;
}
function shows(value: unknown, lens: string): Shows {
  const s = object(value, "output slowerThanMs size");
  if (lens !== "performance") {
    const { output } = exactly(s, ["output"]);
    const symptom = visible(output, "output");
    if (symptom.length < 4) {
      throw new InputError("Expected at least 4 characters of output");
    }
    return { output: symptom };
  }
  const { slowerThanMs, size } = exactly(s, ["slowerThanMs", "size"]);
  if (
    typeof slowerThanMs !== "number" ||
    !Number.isSafeInteger(slowerThanMs) ||
    slowerThanMs < fastest ||
    slowerThanMs > slowest
  ) {
    throw new InputError(`Expected slowerThanMs from ${fastest} to ${slowest}`);
  }
  return { slowerThanMs, size: visible(size, "size") };
}
function problem(value: unknown, label: string, asked: Asked, quotes: Quotes) {
  const p = exactly(value, "id lens title who likelihood cost path quote reproduction".split(" "));
  const id = text(p.id, "id");
  if (!new RegExp(`^${label}[1-9]$`).test(id)) {
    throw new InputError(`Expected an id such as ${label}1`);
  }
  const lens = asked.lenses.find((l) => l.id === p.lens)?.id;
  const likelihood = likelihoods.find((l) => l === p.likelihood);
  if (!lens) {
    throw new InputError("Unknown lens");
  }
  if (!likelihood) {
    throw new InputError(`Expected likelihood ${likelihoods.join(", ")}`);
  }
  const file = path(p.path);
  if (!asked.changed[label]?.includes(file)) {
    throw new InputError(`${file} is not a file this build changed`);
  }
  const quote = visible(p.quote, "quote");
  const reproduction =
    p.reproduction === null ? null : exactly(p.reproduction, ["command", "shows"]);
  return {
    id,
    lens,
    title: visible(p.title, "title"),
    who: visible(p.who, "who"),
    likelihood,
    cost: visible(p.cost, "cost"),
    path: file,
    quote,
    quoteFound: quotes({ in: label, path: file, quote }),
    reproduction: reproduction && {
      command: visible(reproduction.command, "command"),
      shows: at("shows", () => shows(reproduction.shows, lens)),
    },
  };
}
export type ReportedProblem = ReturnType<typeof problem>;

function score(
  value: unknown,
  label: string,
  { needsProblem }: AskedLens,
  known: ReadonlyArray<ReportedProblem>,
  quotes: Quotes,
) {
  const s = exactly(value, ["score", "reason", "cites", "problems"]);
  const points = s.score === cantTell ? null : s.score;
  if (
    points !== null &&
    (typeof points !== "number" || !Number.isInteger(points) || points < 1 || points > 5)
  ) {
    throw new InputError(`Expected a whole score from 1 to 5, or "${cantTell}"`);
  }
  const cites = list(s.cites, (c) => {
    const row = exactly(c, ["in", "path", "quote"]);
    if (row.in !== label && row.in !== "start") {
      throw new InputError(`Expected a quote in ${label} or start`);
    }
    const cite = { in: row.in, path: path(row.path), quote: visible(row.quote, "quote") };
    return { ...cite, verified: quotes(cite) };
  });
  const problems = list(s.problems, (v) => {
    const id = text(v, "problem id");
    if (!known.some((p) => p.id === id)) {
      throw new InputError(`Unknown problem ${id}`);
    }
    return id;
  });
  if (points !== null && !cites.length) {
    throw new InputError("A score needs at least one quote");
  }
  if (new Set(problems).size !== problems.length) {
    throw new InputError("A problem is listed twice");
  }
  if (problems.length && (points === null || points === 5)) {
    throw new InputError("Only a score below 5 can rest on a problem");
  }
  if (needsProblem && points !== null && points < 5 && !problems.length) {
    throw new InputError("A score below 5 has to name the problem behind it");
  }
  return { score: points, reason: visible(s.reason, "reason"), cites, problems };
}

/** Read one judge's whole reply. Any fault rejects all of it. `quotes` says whether quoted code exists. */
export function parseReply(value: unknown, asked: Asked, quotes: Quotes) {
  const reply = exactly(value, ["builds", "merge"]);
  const rows = at("builds", () => exactly(reply.builds, asked.labels));
  const builds = asked.labels.map((label) =>
    at(`builds.${label}`, () => {
      const b = exactly(rows[label], ["scores", "problems"]);
      const problems = list(b.problems, (p) => p).map((p, i) =>
        at(`problems[${i}]`, () => problem(p, label, asked, quotes)),
      );
      if (problems.length > maxProblems) {
        throw new InputError(
          `Expected at most ${maxProblems} problems. Keep the ones that matter most`,
        );
      }
      if (new Set(problems.map((p) => p.id)).size !== problems.length) {
        throw new InputError("Two problems share an id");
      }
      const given = at("scores", () =>
        exactly(
          b.scores,
          asked.lenses.map((l) => l.id),
        ),
      );
      const scores = asked.lenses.map((lens) =>
        at(`scores.${lens.id}`, () => ({
          lens: lens.id,
          ...score(given[lens.id], label, lens, problems, quotes),
        })),
      );
      // Otherwise a score could rest on an unproven problem without showing it.
      for (const p of problems) {
        const own = scores.find((s) => s.lens === p.lens);
        if (own && own.score !== null && own.score < 5 && !own.problems.includes(p.id)) {
          throw new InputError(`scores.${p.lens}: List ${p.id} under this score`);
        }
      }
      if (
        scores.some((s) => s.score !== null) &&
        !scores.some((s) => s.cites.some((c) => c.verified))
      ) {
        throw new InputError("None of the quotes match the code. Copy them exactly");
      }
      return { label, scores, problems };
    }),
  );
  const merge = at("merge", () => {
    const m = exactly(reply.merge, ["build", "reason"]);
    const build = m.build === "none" ? null : asked.labels.find((l) => l === m.build);
    if (build === undefined) {
      throw new InputError(`Expected ${asked.labels.join(", ")} or "none"`);
    }
    return { build, reason: visible(m.reason, "reason") };
  });
  return { builds, merge };
}
export type LensReply = ReturnType<typeof parseReply>;

const flat = (value: string) => value.replaceAll(/\s+/g, " ").trim();
/** Whether a file holds the quoted code. Whitespace may differ. */
export function quoted(file: string | undefined, quote: string) {
  const wanted = flat(quote);
  return wanted.length >= 4 && !!file && flat(file).includes(wanted);
}
