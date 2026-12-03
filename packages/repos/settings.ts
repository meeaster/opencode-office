// The repos package's settings: the office's working repositories, each a checkout at
// `repos/<name>/`. office decodes office.yaml's entry with `settingsSchema` before the definition
// runs; `readEntries` decodes with the same schema, in the package's own words, and adds the one
// rule the schema leaves out (each name once), because the access declaration gets office.yaml's
// settings unchecked, before any package set exists.
import { Effect, Predicate, Result, Schema, SchemaIssue } from "effect";

/** Where working checkouts live, relative to the office root. */
export const checkoutRoot = "repos";

/** A checkout's office-relative folder, as sessions and messages show it. */
export function checkoutPath(name: string): string {
  return `${checkoutRoot}/${name}/`;
}

/** A text field: a string matching `pattern`; any other value, or none, reads `message`. */
function text(pattern: RegExp, message: string, description: string) {
  return Schema.String.annotate({ message, description }).check(Schema.isPattern(pattern, { message }));
}

const required = <S extends Schema.Top>(field: S, message: string) => field.pipe(Schema.annotateKey({ messageMissingKey: message }));

const nameMessage = "must be one folder name under repos/, starting with a letter or digit, such as notes";
const descriptionMessage = "must not be blank";

const Entry = Schema.Struct({
  // One path component, never `.`, `..` or hidden.
  name: required(text(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, nameMessage, "Its folder under repos/: letters, digits, dots, dashes and underscores, starting with a letter or digit"), nameMessage),
  description: required(text(/\S/, descriptionMessage, "What it holds, for every session"), descriptionMessage),
  url: Schema.optionalKey(text(/./, "must be a repository URL", "Its origin, as Git clones it; without one the checkout is the owner's to create")),
  ref: Schema.optionalKey(text(/./, "must be a branch or tag", "The branch or tag the first clone checks out; sync never switches an existing checkout")),
})
  .annotate({ message: "must be a mapping of name, description, url and ref", messageUnexpectedKey: "is not a field; use name, description, url and ref" })
  .check(Schema.makeFilter(entry => entry.ref === undefined || entry.url !== undefined || { path: ["ref"], issue: "needs a url; a local-only checkout has no branch to clone" }));

/** A working repository: local-only without a URL. */
export type Entry = typeof Entry.Type;

const Entries = Schema.Array(Entry).annotate({
  message: "must be a list",
  description: "The office's working repositories, in the order sessions list them. Each is a checkout at repos/<name>/; one with a url is cloned when missing and fetched otherwise, one without is listed only.",
});

export const settingsSchema = Schema.Struct({ entries: Entries.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))) });

/** How a message names an entry: its position, and its name when it has one. */
function label(index: number, entry: unknown): string {
  const name = Predicate.hasProperty(entry, "name") ? entry.name : undefined;

  return typeof name === "string" ? `entries[${index}] (${name})` : `entries[${index}]`;
}

/** The entries, or the first one named twice, said. */
export function uniqueEntries(entries: ReadonlyArray<Entry>): Result.Result<ReadonlyArray<Entry>, string> {
  const seen = new Set<string>();

  for (const [index, entry] of entries.entries()) {
    if (seen.has(entry.name)) {
      return Result.fail(`${label(index, entry)}: name is listed twice; each checkout needs its own folder under repos/`);
    }
    seen.add(entry.name);
  }

  return Result.succeed(entries);
}

const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

/** The first issue of decoding `list`, naming the entry and its field. */
function wording(issue: SchemaIssue.Issue, list: unknown): string {
  const [{ path = [], message }] = formatter(issue).issues;
  const [index, field] = path.map(part => (typeof part === "object" ? part.key : part));

  if (typeof index !== "number") {
    return `entries ${message}`;
  }
  const where = label(index, Array.isArray(list) ? list[index] : undefined);

  return field === undefined ? `${where}: ${message}` : `${where}: ${String(field)} ${message}`;
}

/** The entries of office.yaml's unchecked settings, in its order, or the first problem, naming the entry. */
export function readEntries(settings: { readonly entries?: unknown }): Result.Result<ReadonlyArray<Entry>, string> {
  const list = settings.entries ?? [];
  const decoded = Schema.decodeUnknownResult(Entries)(list, { onExcessProperty: "error" });

  return Result.isFailure(decoded) ? Result.fail(wording(decoded.failure.issue, list)) : uniqueEntries(decoded.success);
}
