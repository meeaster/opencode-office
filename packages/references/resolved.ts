// The references the last sync resolved: the package's own settings first, owned by office.ts,
// then what other packages added to its registry, each with the package that added it. The
// package's `sync` writes the list whole (record.ts); `fullSync`, `office references update` and the
// plugin read it. Pure, so the plugin's bundle takes only this.
import { Result, Schema } from "effect";
import type { Entry } from "@office/core/sdk";
import { Repository } from "./settings.ts";

/** Where the list is, relative to the office root. */
export const resolvedFolder = ".office/data/references/";

export const resolvedPath = `${resolvedFolder}resolved.json`;

/** A reference and who declared it: `office.ts` for the package's settings, else the package that added it. */
export const Resolved = Schema.Struct({ ...Repository.fields, owner: Schema.String.check(Schema.isMinLength(1)) });

export type Resolved = typeof Resolved.Type;

const ResolvedFile = Schema.fromJsonString(Schema.Struct({ references: Schema.Array(Resolved) }));

export const officeOwner = "office.ts";
export const claimant = (owner: string) => owner === officeOwner ? officeOwner : `package ${owner}`;

/** The settings' entries, then the registry's, or the first name given twice, said. */
export function combine(own: ReadonlyArray<Repository>, added: ReadonlyArray<Entry<Repository>>): Result.Result<ReadonlyArray<Resolved>, string> {
  const rows: Array<Resolved> = [...own.map(entry => ({ ...entry, owner: officeOwner })), ...added.map(({ value, owner }) => ({ ...value, owner }))];
  const seen = new Map<string, string>();

  for (const { name, owner } of rows) {
    const first = seen.get(name);

    if (first !== undefined) {
      return Result.fail(first === owner ? `reference ${name} is listed twice by ${claimant(owner)}` : `reference ${name} claimed by both ${claimant(first)} and ${claimant(owner)}`);
    }
    seen.set(name, owner);
  }

  return Result.succeed(rows);
}

/** The list in the file's text, or why it doesn't read. */
export function parseResolved(text: string): Result.Result<ReadonlyArray<Resolved>, string> {
  return Result.mapBoth(Schema.decodeUnknownResult(ResolvedFile)(text), { onFailure: error => `${resolvedPath}: ${error.message}`, onSuccess: file => file.references });
}
