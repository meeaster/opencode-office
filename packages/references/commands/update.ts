import { Console, Effect } from "effect";
import { PackageError } from "@office/core/sdk";
import type { CommandInputs, ItemResult } from "@office/core/sdk";
import { checkoutPath, refresh } from "../checkouts.ts";
import { readResolved } from "../record.ts";
import type { settingsSchema } from "../settings.ts";

/**
 * Clones and updates every reference the last sync resolved, as a full sync does, printing a line
 * for each; fails naming those that failed. Takes no arguments.
 */
export const updateReferences = Effect.fn("references.update")(function* ({ args, office }: Pick<CommandInputs<typeof settingsSchema.Type>, "args" | "office">) {
  if (args.length) {
    return yield* new PackageError({ message: `office references update takes no arguments, not ${args.join(" ")}` });
  }
  const rows = yield* readResolved(office.dir);
  const out = yield* Console.Console;
  const results = yield* Effect.forEach(rows, reference => refresh(office.dir, reference, line => out.error(line), false).pipe(
    Effect.catch(error => Effect.succeed<ItemResult>({ ok: false, reason: error.message })),
    Effect.tap(result => Console.log(`${checkoutPath(reference.name)}: ${result.ok ? result.summary ?? "done" : `FAILED ${result.reason}`}`)),
  ), { concurrency: 4 });
  const failed = rows.filter((_, index) => !results[index].ok).map(reference => reference.name);

  if (failed.length > 0) {
    return yield* new PackageError({ message: `references not updated: ${failed.join(", ")}` });
  }
});
