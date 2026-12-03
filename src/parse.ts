import { Result, Schema, SchemaIssue } from "effect";
import type { SchemaAST } from "effect";

/** Where an issue is, such as `references[0].url`: list positions in brackets, keys after dots, `the file` for the root. */
function location(path: ReadonlyArray<PropertyKey>): string {
  let where = "";

  for (const item of path) {
    const key = String(item);

    where = typeof item === "number" ? `${where}[${key}]` : where === "" ? key : `${where}.${key}`;
  }

  return where === "" ? "the file" : where;
}

/** Whether `value` has a JSON value's shape; any number counts, as JSON.parse reads `1e400` as Infinity. */
function isJson(value: unknown): value is Schema.Json {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return true;
  }

  if (Array.isArray(value)) {
    return value.every(isJson);
  }

  return typeof value === "object" && Object.values(value).every(isJson);
}

/** `text` parsed as JSON, or why it isn't JSON, in JSON.parse's words. */
export function parseJson(text: string): Result.Result<Schema.Json, string> {
  try {
    const parsed: unknown = JSON.parse(text);

    return isJson(parsed) ? Result.succeed(parsed) : Result.fail("not a JSON value");
  } catch (error) {
    return Result.fail(error instanceof Error ? error.message : String(error));
  }
}

/** How a boundary decodes: every issue, and a key the schema doesn't declare is one. */
export const decodeOptions = { errors: "all", onExcessProperty: "error" } as const satisfies SchemaAST.ParseOptions;

const standard = SchemaIssue.makeFormatterStandardSchemaV1();

/** A decode failure as `<field>: <message>` lines, one per issue; `at` is where the decoded value sits. */
export function issueLines(issue: SchemaIssue.Issue, at: ReadonlyArray<PropertyKey> = []): Array<string> {
  return standard(issue).issues.map((item) => `${location([...at, ...(item.path ?? []).map((part) => (typeof part === "object" ? part.key : part))])}: ${item.message}`);
}

/** How a boundary decodes another program's output, which may grow fields: every issue, and a key the schema doesn't declare is dropped. */
export const openDecodeOptions = { errors: "all" } as const satisfies SchemaAST.ParseOptions;

/** `input` decoded by an Effect Schema at a boundary (a parsed YAML or JSON document), or every issue as a line reading `<field>: <message>`. */
export function decode<S extends Schema.ConstraintDecoder<unknown>>(schema: S, input: unknown, options: SchemaAST.ParseOptions = decodeOptions): Result.Result<S["Type"], Array<string>> {
  return Result.mapError(Schema.decodeUnknownResult(schema, options)(input), (error) => issueLines(error.issue));
}
