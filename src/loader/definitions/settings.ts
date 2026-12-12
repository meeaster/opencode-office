import { Predicate, Result, Schema, SchemaIssue } from "effect";
import type { EntrySchema } from "../../../sdk/index.ts";

const strict = { onExcessProperty: "error", errors: "all" } as const;

// The two kinds office words itself stand out from every message Effect writes.
const missing = "\0missing";
const unexpected = "\0unexpected";
const leaves = SchemaIssue.makeFormatterStandardSchemaV1({ leafHook: issue => Predicate.isTagged(issue, "MissingKey") ? missing : Predicate.isTagged(issue, "UnexpectedKey") ? unexpected : SchemaIssue.defaultLeafHook(issue) });

/** Each issue at the leaves of a decoding failure: Effect's message, or a marker for the two kinds, and its path joined with dots. */
function issues(issue: SchemaIssue.Issue) {
  return leaves(issue).issues.map(({ path = [], message }) => ({ message, at: path.map(key => String(typeof key === "object" ? key.key : key)).join(".") }));
}

/**
 * An entry decoded with an Effect registry's schema, defaults applied, or the first issue as
 * `<path> <reason>`; an issue with the whole entry, such as a check across its fields, is its message alone.
 */
export function decodeEntry(schema: EntrySchema, value: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  const decoded = Schema.decodeUnknownResult(schema)(value, strict);

  if (Result.isSuccess(decoded)) {
    return { ok: true, value: decoded.success };
  }
  const [{ message, at }] = issues(decoded.failure.issue);

  if (at === "") {
    return { ok: false, error: message };
  }

  return { ok: false, error: message === unexpected ? `${at} is not declared` : message === missing ? `${at} is required` : `${at}: ${message}` };
}
