// Reads a SKILL.md's YAML front matter the same way in every plugin and in the workflow reader.
import { Result, Schema } from "effect";

const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

const Description = Schema.Struct({
  description: Schema.String.check(Schema.makeFilter(text => text.trim() !== "")),
});

const decodeDescription = Schema.decodeUnknownResult(Description);

/** A SKILL.md's YAML front matter and the Markdown body after it, or undefined without front matter. */
export function splitFrontMatter(text: string): { readonly yaml: string; readonly content: string } | undefined {
  const header = frontMatter.exec(text);

  return header ? { yaml: header[1], content: text.slice(header[0].length) } : undefined;
}

/**
 * Parses a front matter YAML block with Bun's parser, not effect/encoding's Yaml, which drops a
 * folded description's final newline and refuses repeated keys that Bun reads.
 */
export function parseFrontMatterYaml(yaml: string): Result.Result<unknown, string> {
  return Result.try({ try: () => Bun.YAML.parse(yaml), catch: errorMessage });
}

/** The description from a front matter YAML block, or undefined when its YAML or description is invalid. */
export function skillDescription(yaml: string): string | undefined {
  return Result.getOrUndefined(parseFrontMatterYaml(yaml).pipe(Result.flatMap(decodeDescription), Result.map(meta => meta.description)));
}

/** A SKILL.md's description and Markdown body, or undefined without front matter with a description. */
export function parseSkill(text: string): { readonly description: string; readonly content: string } | undefined {
  const split = splitFrontMatter(text);
  const description = split === undefined ? undefined : skillDescription(split.yaml);

  return split === undefined || description === undefined ? undefined : { description, content: split.content };
}
