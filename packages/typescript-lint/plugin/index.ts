// Registers the package's typescript-lint skill from the installed package's SKILL.md.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, Ref, Result, Schema } from "effect";
import { Plugin, Skill } from "@opencode/plugin/effect";
import type { SkillDomain } from "@opencode/plugin/effect/skill";
import { packageFolderOf } from "@office/core/sdk/applied-settings";

class SkillFileError extends Schema.TaggedError<SkillFileError>()("SkillFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const FrontMatter = Schema.Struct({ description: Schema.String.check(Schema.makeFilter(text => text.trim() !== "")) });

const decodeFrontMatter = Schema.decodeUnknownResult(FrontMatter);

const readSkill = Effect.fn("typescriptLint.readSkill")(function* (path: string) {
  const text = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new SkillFileError({ path, message: error instanceof Error ? error.message : String(error) }) });
  const header = frontMatter.exec(text);
  const description = header ? Result.getOrUndefined(Result.try(() => Bun.YAML.parse(header[1])).pipe(Result.flatMap(decodeFrontMatter), Result.map(meta => meta.description))) : undefined;

  if (!header || description === undefined) {
    return yield* new SkillFileError({ path, message: `${path} needs front matter with a description` });
  }

  return yield* Schema.decodeUnknownEffect(Skill.Info)({ id: "typescript-lint", name: "typescript-lint", description, path, content: text.slice(header[0].length) }).pipe(
    Effect.mapError(error => new SkillFileError({ path, message: error.message })),
  );
});

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly skill: Pick<SkillDomain, "transform">;
}

export default Plugin.define({
  id: "typescript-lint",
  effect: (ctx: Host) => Effect.gen(function* () {
    const folder = yield* Effect.orDie(packageFolderOf(import.meta.dirname, "typescript-lint"));
    const path = join(folder, "skills/typescript-lint/SKILL.md");
    const last = yield* Ref.make(Option.none<Skill.Info>());
    // OpenCode calls a transform synchronously; its read runs there, logging through OpenCode's logger.
    const run = Effect.runSyncWith(yield* Effect.context<never>());

    yield* ctx.skill.transform(editor => {
      const skill = run(readSkill(path).pipe(
        Effect.flatMap(read => Ref.set(last, Option.some(read))),
        Effect.catch(error => Effect.logError(`typescript-lint plugin: cannot read typescript-lint: ${error.message}`)),
        Effect.andThen(Ref.get(last)),
      ));

      if (Option.isSome(skill)) {
        editor.add(skill.value);
      }
    });
  }),
});
