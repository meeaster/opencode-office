import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, Ref, Result, Schema } from "effect";
import { Skill } from "@opencode/plugin/effect";
import type { MCPDomain } from "@opencode/plugin/effect/mcp";
import type { SkillDomain } from "@opencode/plugin/effect/skill";

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly skill: Pick<SkillDomain, "transform">;
  readonly mcp: Pick<MCPDomain, "transform">;
}

class SkillFileError extends Schema.TaggedError<SkillFileError>()("SkillFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const decodeFrontMatter = Schema.decodeUnknownResult(Schema.Struct({ description: Schema.String.check(Schema.makeFilter(text => text.trim() !== "")) }));

const readSkill = Effect.fn("hex.readSkill")(function* (path: string) {
  const text = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new SkillFileError({ path, message: error instanceof Error ? error.message : String(error) }) });
  const header = frontMatter.exec(text);
  const description = header ? Result.getOrUndefined(Result.try(() => Bun.YAML.parse(header[1])).pipe(Result.flatMap(decodeFrontMatter), Result.map(meta => meta.description))) : undefined;

  if (!header || description === undefined) {
    return yield* new SkillFileError({ path, message: `${path} needs front matter with a description` });
  }

  return yield* Schema.decodeUnknownEffect(Skill.Info)({ id: "hex", name: "hex", description, path, content: text.slice(header[0].length) }).pipe(
    Effect.mapError(error => new SkillFileError({ path, message: error.message })),
  );
});

/**
 * Registers the package's `hex` skill and, with `mcp` on, Hex's stdio MCP server run through the
 * package's launcher. When the skill can't be read it keeps the last one it read and logs why.
 */
export const registerHex = Effect.fn("hex.register")(function* (host: Host, packageDir: string, settings: { readonly mcp: boolean }) {
  const path = join(packageDir, "skills/hex/SKILL.md");
  const last = yield* Ref.make(Option.none<Skill.Info>());
  // OpenCode calls a transform synchronously; its read runs there, logging through OpenCode's logger.
  const run = Effect.runSyncWith(yield* Effect.context<never>());

  yield* host.skill.transform(editor => {
    const skill = run(readSkill(path).pipe(
      Effect.flatMap(read => Ref.set(last, Option.some(read))),
      Effect.catch(error => Effect.logError(`hex plugin: cannot read the hex skill: ${error.message}`)),
      Effect.andThen(Ref.get(last)),
    ));

    if (Option.isSome(skill)) {
      editor.add(skill.value);
    }
  });

  if (settings.mcp) {
    yield* host.mcp.transform(editor => {
      editor.set("hex", { type: "local", command: [join(packageDir, "bin/hex"), "mcp"] });
    });
  }
});