// The references package: read-only checkouts at `references/<name>/`, the office's own under its
// settings and others that packages add to its registry. Its sync records the combined list in
// `.office/data/references/resolved.json`; a full `office sync`, and the daily job's `office
// references update`, clone a missing one and update the others, one item each; `office sync
// --packages` touches none. Its plugin lists them in every session. Withdrawing an entry leaves its checkout.
import { join } from "node:path";
import { Effect, Result } from "effect";
import { cron } from "@office/core/cron/handles";
import { opencode } from "@office/core/opencode/handles";
import { Package, PackageError } from "@office/core/sdk";
import type { Entries, Problem } from "@office/core/sdk";
import { checkoutPath, checkoutRoot, inspect, originProblem, refresh } from "./checkouts.ts";
import { listReferences } from "./commands/list.ts";
import { updateReferences } from "./commands/update.ts";
import { references } from "./repositories.ts";
import { readResolved, writeResolved } from "./record.ts";
import { combine } from "./resolved.ts";
import type { Resolved } from "./resolved.ts";
import { settingsSchema } from "./settings.ts";
import type { Repository } from "./settings.ts";

/** The settings' entries, then the ones packages added, or the name given twice as the failure. */
function resolved(own: ReadonlyArray<Repository>, entries: Entries) {
  return Effect.fromResult(combine(own, entries(references))).pipe(Effect.mapError(message => new PackageError({ message })));
}

/** What `check` reports of one reference: a missing checkout, or one sync won't update. */
const problems = Effect.fnUntraced(function* (office: string, reference: Resolved) {
  const where = checkoutPath(reference.name);
  const found = yield* inspect(office, reference.name);

  if (found.kind === "missing") {
    return [{ level: "failed", message: `reference ${reference.name}: ${where} is missing; office sync clones it` } satisfies Problem];
  }
  const problem = found.kind === "other" ? found.problem : yield* originProblem(join(office, checkoutRoot, reference.name), reference.url);

  return problem === undefined ? [] : [{ level: "failed", message: `reference ${reference.name}: ${where} ${problem}; sync won't update it` } satisfies Problem];
});

export default Package.define({
  settings: settingsSchema,
  commands: {
    "references list": { summary: "Show desired references and their claimants without fetching", result: listReferences },
    "references update": { summary: "Clone and update the references the last sync resolved, as a full sync does", run: updateReferences },
  },
  setup: ctx => Effect.gen(function* () {
    yield* ctx.registry(references);
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* cron.jobs.add(ctx, { name: "update", schedule: "0 6 * * *", script: "scripts/update.sh" });
  }),
  // .office/ is already out of commits, and a package can't exclude inside it.
  sync: ({ office, entries, settings }) => Effect.gen(function* () {
    yield* writeResolved(office.dir, yield* resolved(settings.entries, entries));
  }),
  fullSync: ({ office, verbose }) => readResolved(office.dir).pipe(Effect.map(rows => rows.map(reference => ({
    item: checkoutPath(reference.name),
    run: (output: (line: string) => void) => refresh(office.dir, reference, output, verbose),
  })))),
  check: ({ office, entries, settings }) => Effect.gen(function* () {
    // The record is what updates and sessions read: one that doesn't read is a problem of its own.
    const record = yield* readResolved(office.dir).pipe(Effect.match({ onFailure: error => [{ level: "failed", message: error.message } satisfies Problem], onSuccess: () => [] }));
    const rows = combine(settings.entries, entries(references));

    if (Result.isFailure(rows)) {
      return [...record, { level: "failed", message: rows.failure } satisfies Problem];
    }

    return [...record, ...(yield* Effect.forEach(rows.success, reference => problems(office.dir, reference))).flat()];
  }),
});
