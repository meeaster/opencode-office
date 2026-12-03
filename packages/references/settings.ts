// The references package's settings: the office's own references, each a read-only checkout at
// `references/<name>/`, with the same fields as an entry other packages add to its registry.
// office decodes office.yaml's entry with `settingsSchema` before the definition runs; `readEntries`
// decodes with the same schema for the access declaration, which gets office.yaml's settings
// unchecked, before any package set exists.
import { Effect, Result, Schema, SchemaIssue } from "effect";

function text(message: string, description: string, pattern = /./) {
  return Schema.String.annotate({ message, description }).check(Schema.isPattern(pattern, { message }));
}

const nameMessage = "must be lowercase letters, digits and dashes, starting with a letter or digit";

export const Repository = Schema.Struct({
  name: text(nameMessage, "Its folder under references/", /^[a-z0-9][a-z0-9-]*$/).pipe(Schema.annotateKey({ messageMissingKey: nameMessage })),
  url: text("must be a repository URL", "Its origin, as Git clones it").pipe(Schema.annotateKey({ messageMissingKey: "must be a repository URL" })),
  // Never an option to Git.
  ref: Schema.optionalKey(text("must be a branch or tag, not starting with -", "The branch or tag sync checks out; the remote's default branch without one", /^[^-]/)),
  description: Schema.optionalKey(text("must not be empty", "What it holds, for every session")),
}).annotate({ message: "must be a mapping of name, url, ref and description", messageUnexpectedKey: "is not a field; use name, url, ref and description" });

/** A reference: a read-only checkout at `references/<name>/`. */
export type Repository = typeof Repository.Type;

const Entries = Schema.Array(Repository).annotate({
  message: "must be a list",
  description: "The office's own references, in the order sessions list them, before those other packages add. Each is a read-only checkout at references/<name>/, cloned when missing and updated to its ref otherwise.",
});

export const settingsSchema = Schema.Struct({ entries: Entries.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))) });

const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

/** The first issue of decoding `list`, naming the entry and its field. */
function wording(issue: SchemaIssue.Issue): string {
  const [{ path = [], message }] = formatter(issue).issues;
  const [index, field] = path.map(part => (typeof part === "object" ? part.key : part));

  if (typeof index !== "number") {
    return `entries ${message}`;
  }

  return field === undefined ? `entries[${index}]: ${message}` : `entries[${index}]: ${String(field)} ${message}`;
}

/** The entries of office.yaml's unchecked settings, in its order, or the first problem, naming the entry. */
export function readEntries(settings: { readonly entries?: unknown }): Result.Result<ReadonlyArray<Repository>, string> {
  const decoded = Schema.decodeUnknownResult(Entries)(settings.entries ?? [], { onExcessProperty: "error" });

  return Result.isFailure(decoded) ? Result.fail(wording(decoded.failure.issue)) : Result.succeed(decoded.success);
}
