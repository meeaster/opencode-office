// Gives every session the package's share-artifact skill. A package reaches OpenCode only through
// its plugin, so the skill is registered here instead of being linked into .opencode/skills/.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, Ref, Schema } from "effect";
import { Plugin, Skill } from "@opencode/plugin/effect";
import type { SessionDomain } from "@opencode/plugin/effect/session";
import type { SkillDomain } from "@opencode/plugin/effect/skill";
import { packageFolderOf } from "@office/core/sdk/applied-settings";

const guidance = "`artifacts/` holds only folders the user asked to share or publish. They may become public. Never put effort hubs, plans, evidence, checkouts or worker output there. Use `scratch/` for working files. Follow the `share-artifact` skill.";

class ArtifactShareFileError extends Schema.TaggedError<ArtifactShareFileError>()("ArtifactShareFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const Header = Schema.Struct({ description: Schema.String.check(Schema.makeFilter(text => text.trim() !== "")) });

const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The skill as OpenCode registers it: the description from its front matter and the body after it. */
const readSkill = Effect.fn("artifact-share.readSkill")(function* (path: string) {
  const text = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new ArtifactShareFileError({ path, message: errorMessage(error) }) });
  const header = frontMatter.exec(text);

  if (header === null) {
    return yield* new ArtifactShareFileError({ path, message: `${path} has no front matter` });
  }
  // Bun's parser, not effect/encoding's Yaml, which drops a folded description's final newline.
  const meta = yield* Effect.try({ try: () => Bun.YAML.parse(header[1]), catch: error => new ArtifactShareFileError({ path, message: `${path}: ${errorMessage(error)}` }) }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Header)),
    Effect.mapError(() => new ArtifactShareFileError({ path, message: `${path} has no description` })),
  );

  // Its references/ are read relative to this path.
  return yield* Schema.decodeUnknownEffect(Skill.Info)({ id: "share-artifact", name: "share-artifact", description: meta.description, path, content: text.slice(header[0].length) }).pipe(
    Effect.mapError(error => new ArtifactShareFileError({ path, message: error.message })),
  );
});

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly session: Pick<SessionDomain, "hook"> & { readonly instructions: { readonly entry: Pick<SessionDomain["instructions"]["entry"], "put"> } };
  readonly skill: Pick<SkillDomain, "transform">;
}

export default Plugin.define({
  id: "artifact-share",
  effect: (ctx: Host) => Effect.gen(function* () {
    const folder = yield* Effect.orDie(packageFolderOf(import.meta.dirname, "artifact-share"));
    const path = join(folder, "skills/share-artifact/SKILL.md");
    const last = yield* Ref.make(Option.none<Skill.Info>());
    // OpenCode calls a transform synchronously; its reads run there, logging through OpenCode's logger.
    const run = Effect.runSyncWith(yield* Effect.context<never>());

    yield* ctx.skill.transform(editor => {
      const skill = run(readSkill(path).pipe(
        Effect.flatMap(skill => Ref.set(last, Option.some(skill))),
        Effect.catch(error => Effect.logError(`artifact-share plugin: cannot read share-artifact: ${error.message}`)),
        Effect.andThen(Ref.get(last)),
      ));

      if (Option.isSome(skill)) {
        editor.add(skill.value);
      }
    });

    const attached = new Set<string>();

    yield* ctx.session.hook("prompt", ({ sessionID }) => attached.has(sessionID)
      ? Effect.void
      : ctx.session.instructions.entry.put({ sessionID, key: "artifact-share", value: guidance }).pipe(
        Effect.andThen(Effect.sync(() => attached.add(sessionID))),
        Effect.catch(error => Effect.logError(`artifact-share plugin: cannot add publishing guidance: ${String(error)}`)),
      ));
  }),
});
