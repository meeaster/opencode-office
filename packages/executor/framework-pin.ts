import { Result, Schema } from "effect";

// Locate the JSON value in the source so changing the pin keeps all other bytes.
function propertyOffset(source: string, start: number, key: string): number | undefined {
  const tokens = /("(?:[^"\\]|\\.)*")(\s*:\s*)?|[[\]{}]/g;
  tokens.lastIndex = start + 1;
  let depth = 0;
  let offset: number | undefined;

  for (let token = tokens.exec(source); token !== null; token = tokens.exec(source)) {
    const [text, string, colon] = token;

    if (text === "}" && depth === 0) {
      return offset;
    }

    if (text === "{" || text === "[") {
      depth++;
    }

    if (text === "}" || text === "]") {
      depth--;
    }

    if (depth === 0 && colon !== undefined && JSON.parse(string) === key) {
      offset = tokens.lastIndex;
    }
  }

  return undefined;
}

/**
 * Edits only the string value at `dependencies.apps`; a correct pin keeps its original spelling.
 * Fails with the message for a source that isn't JSON or has no such string.
 */
export function withFramework(source: string, version: string, path: string): Result.Result<{ text: string; previous: string }, string> {
  try {
    JSON.parse(source);
  } catch (error) {
    return Result.fail(error instanceof Error ? error.message : String(error));
  }

  const root = source.search(/\S/);
  const dependencies = source[root] === "{" ? propertyOffset(source, root, "dependencies") : undefined;
  const offset = dependencies !== undefined && source[dependencies] === "{" ? propertyOffset(source, dependencies, "apps") : undefined;
  const value = /"(?:[^"\\]|\\.)*"/y;
  value.lastIndex = offset ?? 0;
  const token = offset === undefined ? null : value.exec(source);

  if (token === null) {
    return Result.fail(`${path} must declare dependencies.apps as a version string`);
  }

  const previous = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.String))(token[0]);
  const text = previous === version ? source : source.slice(0, token.index) + JSON.stringify(version) + source.slice(value.lastIndex);

  return Result.succeed({ text, previous });
}
