// The repos package: the office's working repositories, declared under its settings, each a
// checkout at `repos/<name>/`. A full `office sync` clones a missing one with a URL and fetches
// the others without advancing them, one item each, so one unavailable remote stops no other work;
// `office sync --packages` and `office packages update` touch none. Every session gets the
// inventory, missing checkouts included. Withdrawing an entry, or the package, leaves its checkout.
import { join } from "node:path";
import { Effect, Result } from "effect";
import { Package, PackageError, type Problem } from "@office/sdk";
import { checkoutPath, checkoutRoot, inspect, originProblem, syncCheckout } from "./checkouts.ts";
import { type Entry, settingsSchema, uniqueEntries } from "./settings.ts";

/** What is at an entry's folder, as sync, check and sessions all classify it. */
function found(office: string, entry: Entry) {
  return inspect(office, entry.name, entry.url !== undefined);
}

/** The session text: every entry, in office.yaml's order, with whether its checkout is here. */
const inventory = Effect.fnUntraced(function* (office: string, entries: readonly Entry[]) {
  if (entries.length === 0) return "";
  const lines = yield* Effect.forEach(entries, entry => Effect.gen(function* () {
    const here = yield* found(office, entry);
    const notes = [entry.url === undefined ? "local only" : "", here.kind === "missing" ? "missing here" : here.kind === "other" ? `not a checkout here: ${here.problem}` : ""].filter(Boolean);

    return `- \`${checkoutPath(entry.name)}\`: ${entry.description.trim()}${notes.length ? ` (${notes.join(", ")})` : ""}`;
  }));

  return [
    "# Working repositories",
    "",
    `The office's working repositories, declared under the \`repos\` package's \`settings.entries\` in \`office.yaml\`: checkouts under \`${checkoutRoot}/\` to edit, commit and push in. Paths are relative to the office root. Full \`office sync\` clones a missing one that has a URL and fetches the others without changing their branch, index or files; one without a URL is the owner's to create. A checkout's own instructions apply in sessions started inside it.`,
    "",
    ...lines,
  ].join("\n");
});

/** What `check` reports of one entry: a missing checkout, or one sync wouldn't fetch. */
const entryProblems = Effect.fnUntraced(function* (office: string, entry: Entry) {
  const here = yield* found(office, entry);
  const where = checkoutPath(entry.name);

  if (here.kind === "missing") return [{ level: "warning", message: entry.url === undefined ? `${where} is missing; it is local only, so sync doesn't create it` : `${where} is missing; office sync clones it` } satisfies Problem];

  if (entry.url === undefined) return here.kind === "other" ? [{ level: "warning", message: `${where} ${here.problem}` } satisfies Problem] : [];
  const problem = here.kind === "other" ? here.problem : yield* originProblem(office, join(office, checkoutRoot, entry.name), entry.url);

  return problem === undefined ? [] : [{ level: "failed", message: `${where} ${problem}; sync won't fetch it` } satisfies Problem];
});

/** The entries, or the one named twice as the failure. */
function listed(entries: readonly Entry[]) {
  return Effect.fromResult(uniqueEntries(entries)).pipe(Effect.mapError(message => new PackageError({ message })));
}

export default Package.define({
  settings: settingsSchema,
  // The rule the schema leaves out (each name once) fails the sync's admission, naming the entry:
  // no package set is published, so no checkout's Git runs and sessions keep the last inventory.
  setup: ({ settings }) => Effect.asVoid(listed(settings.entries)),
  fullSync: ({ office, settings, verbose }) => Effect.gen(function* () {
    const entries = yield* listed(settings.entries);

    return entries.flatMap(entry => {
      const { url } = entry;

      return url === undefined ? [] : [{ item: checkoutPath(entry.name), run: (output: (line: string) => void) => syncCheckout(office.dir, { ...entry, url }, output, verbose) }];
    });
  }),
  session: ({ office, settings }) => Result.match(uniqueEntries(settings.entries), {
    onFailure: message => Effect.succeed(`# Working repositories\n\nThe \`repos\` package's settings in \`office.yaml\` are wrong, so this session has no inventory: ${message}`),
    onSuccess: entries => inventory(office.dir, entries),
  }),
  check: ({ office, settings }) => Result.match(uniqueEntries(settings.entries), {
    onFailure: message => Effect.succeed([{ level: "failed", message } satisfies Problem]),
    onSuccess: entries => Effect.forEach(entries, entry => entryProblems(office.dir, entry)).pipe(Effect.map(problems => problems.flat())),
  }),
});
