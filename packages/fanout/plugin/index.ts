// Registers the package's fanout skill from the installed package's SKILL.md.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, Ref, Schema } from "effect";
import { Plugin, Skill } from "@opencode/plugin/effect";
import type { SkillDomain } from "@opencode/plugin/effect/skill";
import { packageFolderOf } from "@office/core/sdk/applied-settings";
import { parseSkill } from "@office/core/sdk/skill";

class SkillFileError extends Schema.TaggedError<SkillFileError>()("SkillFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const readSkill = Effect.fn("fanout.readSkill")(function* (path: string) {
  const text = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new SkillFileError({ path, message: error instanceof Error ? error.message : String(error) }) });
  const skill = parseSkill(text);

  if (skill === undefined) {
    return yield* new SkillFileError({ path, message: `${path} needs front matter with a description` });
  }

  return yield* Schema.decodeUnknownEffect(Skill.Info)({ id: "fanout", name: "fanout", description: skill.description, path, content: skill.content }).pipe(
    Effect.mapError(error => new SkillFileError({ path, message: error.message })),
  );
});

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly skill: Pick<SkillDomain, "transform">;
}

export default Plugin.define({
  id: "fanout",
  effect: (ctx: Host) => Effect.gen(function* () {
    const folder = yield* Effect.orDie(packageFolderOf(import.meta.dirname, "fanout"));
    const path = join(folder, "skills/fanout/SKILL.md");
    const last = yield* Ref.make(Option.none<Skill.Info>());
    // OpenCode calls a transform synchronously; its read runs there, logging through OpenCode's logger.
    const run = Effect.runSyncWith(yield* Effect.context<never>());

    yield* ctx.skill.transform(editor => {
      const skill = run(readSkill(path).pipe(
        Effect.flatMap(read => Ref.set(last, Option.some(read))),
        Effect.catch(error => Effect.logError(`fanout plugin: cannot read fanout: ${error.message}`)),
        Effect.andThen(Ref.get(last)),
      ));

      if (Option.isSome(skill)) {
        editor.add(skill.value);
      }
    });
  }),
});
