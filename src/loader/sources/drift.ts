import { readRecord, sourceDifferences, sourceFile } from "./copies.ts";
import { describeRecord, embeddedPackage, fileHashes, localEdits, readOnlyNote } from "./records.ts";
import type { ResolvedPackage } from "./selection.ts";

/** Checks a package's copy: whether its files are the ones office sync put there. */
export async function sourceDrift({ dir, entry, kind }: ResolvedPackage) {
  const copyNotes: string[] = [];
  let ok = true;

  if (kind !== "local") {
    ok = await pulledCopy(dir, kind, entry.name, copyNotes);

    const record = readRecord(dir);

    if (kind === "remote" && entry.source !== undefined && record !== undefined && !("repo" in record && !sourceDifferences(record, entry.source).length)) {
      copyNotes.push(`office.yaml asks for ${entry.source.ref}; office sync updates it`);
      ok = false;
    }
  }

  return { ok, copyNotes };
}

/**
 * Whether a pulled-in package's files are the copy office sync put there, and for a built-in one,
 * this executable's copy. Each note is added to `notes`; returns whether the copy is as it should be.
 */
async function pulledCopy(dir: string, kind: "built-in" | "remote", name: string, notes: string[]): Promise<boolean> {
  const record = readRecord(dir);

  if (record === undefined) {
    notes.push(`no readable ${sourceFile} (office sync replaces the copy)`);

    return false;
  }

  notes.push(`from ${describeRecord(record)}`);

  const edits = localEdits(dir, record);

  if (edits.length > 0) {
    notes.push(`package files edited: ${edits.join(", ")}; office sync restores them, as ${readOnlyNote}`);

    return false;
  }

  if (kind === "built-in") {
    const { hashes } = await embeddedPackage(name);

    if (!Bun.deepEquals(fileHashes(dir), hashes)) {
      notes.push("differs from this office executable's copy (office sync updates it)");

      return false;
    }
  }

  notes.push("package files as copied");

  return true;
}
