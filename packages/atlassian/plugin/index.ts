import { existsSync, readFileSync, unwatchFile, watchFile } from "node:fs";
import type { Stats } from "node:fs";
import { join } from "node:path";
import { Effect, Queue, Ref, Schema, Stream } from "effect";
import { Plugin, Skill } from "@opencode/plugin/effect";
import type { SkillDomain } from "@opencode/plugin/effect/skill";
import { officeRootOf } from "@office/core/sdk/applied-settings";

export interface Host {
  readonly skill: Pick<SkillDomain, "transform" | "reload">;
}

class SkillError extends Schema.TaggedError<SkillError>()("Atlassian.SkillError", { message: Schema.String }) {}

const readSkill = Effect.fn("atlassian.readSkill")(function* (folder: string, id: string) {
  const path = join(folder, id, "SKILL.md");
  const { header, body } = yield* Effect.try({
    try: () => {
      const text = readFileSync(path, "utf8");
      const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
      if (!match) {
        throw new Error("Missing front matter");
      }
      return { header: Bun.YAML.parse(match[1]), body: text.slice(match[0].length) };
    },
    catch: error => new SkillError({ message: `${path}: ${error}` }),
  });
  const { description } = yield* Schema.decodeUnknownEffect(Schema.Struct({ name: Schema.Literal(id), description: Schema.NonEmptyString }))(header);
  return yield* Schema.decodeUnknownEffect(Skill.Info)({
    id, name: id, path,
    description: id === "twg" ? "Use the Teamwork Graph CLI with twg-jira for Jira issues or twg-confluence for Confluence pages." : description,
    content: id === "twg" ? `Office provides twg-jira and twg-confluence through OpenCode, independently of the CLI's skills list.\n\n${body}` : body,
  });
});

export default Plugin.define({
  id: "atlassian",
  effect: (ctx: Host) => Effect.gen(function* () {
    const office = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    const folder = join(office, ".office/data/atlassian/skills");
    const skills = yield* Ref.make<ReadonlyArray<Skill.Info>>([]);
    const refresh = Effect.forEach(["twg", "twg-jira", "twg-confluence"], id => readSkill(folder, id)).pipe(
      Effect.flatMap(next => Ref.set(skills, next)),
      Effect.catch(error => Effect.logError(`atlassian: ${error.message}`)),
    );
    if (existsSync(folder)) {
      yield* refresh;
    }
    yield* ctx.skill.transform(editor => {
      for (const skill of Ref.getUnsafe(skills)) {
        editor.add(skill);
      }
    });

    // Sync can load the plugin before the postinstall publishes the directory.
    yield* Stream.callback<void>(queue => {
      const changed = (current: Stats) => {
        if (current.isDirectory()) {
          Queue.offerUnsafe(queue, undefined);
        }
      };
      return Effect.acquireRelease(
        Effect.sync(() => watchFile(folder, { persistent: false }, changed)),
        () => Effect.sync(() => unwatchFile(folder, changed)),
      );
    }).pipe(
      Stream.runForEach(() => refresh.pipe(Effect.andThen(ctx.skill.reload()))),
      Effect.forkScoped({ startImmediately: true }),
    );
  }),
});
