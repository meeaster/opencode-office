import { Effect } from "effect";
import { OfficeError } from "../../office.ts";
import { readRecord, sourceDifferences, sourceFile } from "./copies.ts";
import { describeRecord, embeddedPackage, localEdits, readOnlyNote, unrunnableCommands } from "./records.ts";
import type { PackageRecord } from "./records.ts";
import type { ResolvedPackage } from "./selection.ts";

/** Checks a package's copy: whether its files are the ones office sync put there. */
export const sourceDrift = Effect.fn("drift.sourceDrift")(function* ({ dir, entry, kind }: ResolvedPackage) {
  const copyNotes: Array<string> = [];
  let ok = true;

  if (kind !== "local") {
    const record = yield* readRecord(dir);

    ok = yield* pulledCopy(dir, record, kind, entry.name, copyNotes);

    if (kind === "remote" && entry.source !== undefined && record !== undefined && !("repo" in record && !sourceDifferences(record, entry.source).length)) {
      copyNotes.push(`office.yaml asks for ${entry.source.ref}; office sync updates it`);
      ok = false;
    }
  }

  return { ok, copyNotes };
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/**
 * Whether a pulled-in package's files are the copy office sync put there, and for a built-in one,
 * this executable's copy. Each note is added to `notes`; succeeds with whether the copy is as it should be.
 */
const pulledCopy = Effect.fnUntraced(function* (dir: string, record: PackageRecord | undefined, kind: "built-in" | "remote", name: string, notes: Array<string>) {
  if (record === undefined) {
    notes.push(`no readable ${sourceFile} (office sync replaces the copy)`);

    return false;
  }

  notes.push(`from ${describeRecord(record)}`);

  const edits = yield* localEdits(dir, record);

  if (edits.length > 0) {
    notes.push(`package files edited: ${edits.join(", ")}; office sync restores them, as ${readOnlyNote}`);

    return false;
  }

  if (kind === "built-in") {
    const { hashes } = yield* embeddedPackage(name);

    // With no local edits, the files on disk are exactly the record's, so the record stands in for hashing them again.
    if (!Bun.deepEquals(record.files, hashes)) {
      notes.push("differs from this office executable's copy (office sync updates it)");

      return false;
    }

    const unrunnable = yield* unrunnableCommands(dir, Object.keys(hashes));

    if (unrunnable.length > 0) {
      notes.push(`${unrunnable.join(", ")} not executable (office sync restores the mode)`);

      return false;
    }
  }

  notes.push("package files as copied");

  return true;
});
