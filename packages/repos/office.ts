// The repos package: the office's working repositories, declared under its settings, each a
// checkout at `repos/<name>/`. A full `office sync` clones a missing one with a URL and fetches
// the others without advancing them, one item each, so one unavailable remote stops no other work;
// `office sync --packages` and `office packages update` touch none. Its OpenCode plugin gives every
// session the inventory, missing checkouts included. Withdrawing an entry, or the package, leaves its checkout.
import { join } from "node:path";
import { Effect, Result } from "effect";
import { opencode } from "@office/core/opencode/handles";
import { Package, PackageError } from "@office/core/sdk";
import type { Problem } from "@office/core/sdk";
import { inspect, originProblem, syncCheckout } from "./checkouts.ts";
import { checkoutPath, checkoutRoot, settingsSchema, uniqueEntries } from "./settings.ts";
import type { Entry } from "./settings.ts";

/** What `check` reports of one entry: a missing checkout, or one sync wouldn't fetch. */
const entryProblems = Effect.fnUntraced(function* (office: string, entry: Entry) {
  const here = yield* inspect(office, entry.name, entry.url !== undefined);
  const where = checkoutPath(entry.name);

  if (here.kind === "missing") {
    return [{ level: "warning", message: entry.url === undefined ? `${where} is missing; it is local only, so sync doesn't create it` : `${where} is missing; office sync clones it` } satisfies Problem];
  }

  if (entry.url === undefined) {
    return here.kind === "other" ? [{ level: "warning", message: `${where} ${here.problem}` } satisfies Problem] : [];
  }
  const problem = here.kind === "other" ? here.problem : yield* originProblem(office, join(office, checkoutRoot, entry.name), entry.url);

  return problem === undefined ? [] : [{ level: "failed", message: `${where} ${problem}; sync won't fetch it` } satisfies Problem];
});

/** The entries, or the one named twice as the failure. */
function listed(entries: ReadonlyArray<Entry>) {
  return Effect.fromResult(uniqueEntries(entries)).pipe(Effect.mapError(message => new PackageError({ message })));
}

export default Package.define({
  settings: settingsSchema,
  // The rule the schema leaves out (each name once) fails the sync's admission, naming the entry:
  // no package set is published, so no checkout's Git runs and sessions keep the last inventory.
  setup: ctx => Effect.gen(function* () {
    yield* listed(ctx.settings.entries);
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
  }),
  fullSync: ({ office, settings, verbose }) => Effect.gen(function* () {
    const entries = yield* listed(settings.entries);

    return entries.flatMap(entry => {
      const { url } = entry;

      return url === undefined ? [] : [{ item: checkoutPath(entry.name), run: (output: (line: string) => void) => syncCheckout(office.dir, { ...entry, url }, output, verbose) }];
    });
  }),
  check: ({ office, settings }) => Result.match(uniqueEntries(settings.entries), {
    onFailure: message => Effect.succeed([{ level: "failed", message } satisfies Problem]),
    onSuccess: entries => Effect.forEach(entries, entry => entryProblems(office.dir, entry)).pipe(Effect.map(problems => problems.flat())),
  }),
});
