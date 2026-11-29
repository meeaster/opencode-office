import { Result, Schema, SchemaIssue, type SchemaAST } from "effect";
import type * as v from "valibot";

/** Where an issue is, such as `references[0].url`: list positions in brackets, keys after dots, `the file` for the root. */
function location(path: readonly PropertyKey[]): string {
  let where = "";

  for (const item of path) {
    const key = String(item);

    where = typeof item === "number" ? `${where}[${key}]` : where === "" ? key : `${where}.${key}`;
  }

  return where === "" ? "the file" : where;
}

export type Parsed<Output> = { ok: true; value: Output } | { ok: false; errors: string[] };

/**
 * The outcome of `v.safeParse` at a boundary (a parsed YAML or JSON document), with each error
 * reading `<field>: <what it expected>`.
 */
export function check<Schema extends v.GenericSchema>(result: v.SafeParseResult<Schema>): Parsed<v.InferOutput<Schema>> {
  if (result.success) return { ok: true, value: result.output };

  return { ok: false, errors: result.issues.map((issue) => `${location((issue.path ?? []).map((item) => (item.type === "array" ? Number(item.key) : String(item.key))))}: ${issue.message}`) };
}

/** How a boundary decodes: every issue, and a key the schema doesn't declare is one. */
export const decodeOptions = { errors: "all", onExcessProperty: "error" } as const satisfies SchemaAST.ParseOptions;

/** How a boundary decodes a document it reads only part of: every issue, and a key the schema doesn't declare is dropped. */
export const partialOptions = { errors: "all" } as const satisfies SchemaAST.ParseOptions;

const standard = SchemaIssue.makeFormatterStandardSchemaV1();

/** A decode failure as `<field>: <message>` lines, one per issue; `at` is where the decoded value sits. */
export function issueLines(issue: SchemaIssue.Issue, at: readonly PropertyKey[] = []): string[] {
  return standard(issue).issues.map((item) => `${location([...at, ...(item.path ?? []).map((part) => (typeof part === "object" ? part.key : part))])}: ${item.message}`);
}

/**
 * `input` decoded by an Effect Schema at a boundary (a parsed YAML or JSON document), with each
 * error reading `<field>: <message>`; `partialOptions` in place of `decodeOptions` drops unknown keys.
 */
export function decode<S extends Schema.ConstraintDecoder<unknown>>(schema: S, input: unknown, options: SchemaAST.ParseOptions = decodeOptions): Parsed<S["Type"]> {
  const result = Schema.decodeUnknownResult(schema, options)(input);

  return Result.isSuccess(result) ? { ok: true, value: result.success } : { ok: false, errors: issueLines(result.failure.issue) };
}
