// What every office needs from OpenCode, for every session in any folder of the office:
//
// - the office's guidance for the session's folder, from instructions.ts, which `office
//   instructions [folder]` also runs. It is attached as a session instruction entry, refreshed on
//   each prompt, so it follows the applied guidance and reaches every provider (claude-agent included);
// - every skill in this package's skills/ directory;
// - the `compact_session` tool, from compact-session.ts, which compacts the session calling it.
//
// `office sync` bundles this plugin and its imports into index.js, leaving `effect` and `@opencode/plugin` to
// OpenCode; `office sync` restores that copy. OpenCode gives a plugin no platform services, so its
// file reads are Node's, inside named Effects.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, Ref, Schema } from "effect";
import { Plugin, Skill } from "@opencode/plugin/effect";
import type { Location } from "@opencode/plugin/effect";
import type { SkillDomain } from "@opencode/plugin/effect/skill";
import type { SessionDomain } from "@opencode/plugin/effect/session";
import type { ToolDomain } from "@opencode/plugin/effect/tool";
import { packageFolderOf } from "@office/core/sdk/applied-settings";
import { compactSessionTool } from "./compact-session.ts";
import { officeInstructions } from "./instructions.ts";

class OfficeFileError extends Schema.TaggedError<OfficeFileError>()("OfficeFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const Header = Schema.Struct({ description: Schema.String.check(Schema.makeFilter(text => text.trim() !== "")) });

const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

const readText = Effect.fn("office.readText")(function* (path: string) {
  return yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new OfficeFileError({ path, message: errorMessage(error) }) });
});

/** A skill as OpenCode registers it: the description from its front matter and the body after it. */
const readSkill = Effect.fn("office.readSkill")(function* (skillsDir: string, id: string) {
  const path = join(skillsDir, id, "SKILL.md");
  const text = yield* readText(path);
  const header = frontMatter.exec(text);

  if (header === null) {
    return yield* new OfficeFileError({ path, message: `${path} has no front matter` });
  }
  // Bun's parser, not effect/encoding's Yaml, which drops a folded description's final newline.
  const meta = yield* Effect.try({ try: () => Bun.YAML.parse(header[1]), catch: error => new OfficeFileError({ path, message: `${path}: ${errorMessage(error)}` }) }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Header)),
    Effect.mapError(() => new OfficeFileError({ path, message: `${path} has no description` })),
  );

  return yield* Schema.decodeUnknownEffect(Skill.Info)({ id, name: id, description: meta.description, path, content: text.slice(header[0].length) }).pipe(
    Effect.mapError(error => new OfficeFileError({ path, message: error.message })),
  );
});

const listSkills = Effect.fn("office.listSkills")(function* (skillsDir: string) {
  return yield* Effect.try({ try: () => readdirSync(skillsDir), catch: error => new OfficeFileError({ path: skillsDir, message: errorMessage(error) }) });
});

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly location: Pick<Location.Info, "directory">;
  readonly skill: Pick<SkillDomain, "transform">;
  readonly session: Pick<SessionDomain, "hook" | "compact"> & { readonly instructions: { readonly entry: Pick<SessionDomain["instructions"]["entry"], "put"> } };
  readonly tool: Pick<ToolDomain, "transform">;
}

export default Plugin.define({
  id: "office",
  effect: (ctx: Host) => Effect.gen(function* () {
    const folder = yield* Effect.orDie(packageFolderOf(import.meta.dirname, "office"));
    const skillsDir = join(folder, "skills");
    // OpenCode calls a transform synchronously; its reads run there, logging through OpenCode's logger.
    const run = Effect.runSyncWith(yield* Effect.context<never>());

    // The text last attached to each session, so an unchanged text isn't announced again.
    const attached = new Map<string, string>();

    // One instance per session folder, so the guidance is scoped to that folder.
    yield* ctx.session.hook("prompt", ({ sessionID }) => officeInstructions(ctx.location.directory).pipe(
      Effect.flatMap(text => text === "" || attached.get(sessionID) === text
        ? Effect.void
        : ctx.session.instructions.entry.put({ sessionID, key: "office", value: text }).pipe(Effect.andThen(Effect.sync(() => attached.set(sessionID, text))))),
      Effect.catch(error => Effect.logError(`office plugin: cannot attach the office's guidance: ${errorMessage(error)}`)),
    ));

    // Read on each load of the skills, so a restored copy's text arrives without a restart; a
    // skill that can't be read keeps its last good copy.
    const lastSkills = yield* Ref.make(new Map<string, Skill.Info>());

    const readSkills = Effect.gen(function* () {
      const earlier = yield* Ref.get(lastSkills);
      const next = new Map<string, Skill.Info>();

      for (const id of yield* listSkills(skillsDir)) {
        const skill = yield* readSkill(skillsDir, id).pipe(
          Effect.map(Option.some),
          Effect.catch(error => Effect.logError(`office plugin: cannot read ${id}: ${error.message}`).pipe(Effect.as(Option.fromNullishOr(earlier.get(id))))),
        );

        if (Option.isSome(skill)) {
          next.set(id, skill.value);
        }
      }

      yield* Ref.set(lastSkills, next);
    }).pipe(
      Effect.catch(error => Effect.logError(`office plugin: cannot list skills: ${error.message}`)),
      Effect.andThen(Ref.get(lastSkills)),
    );

    yield* ctx.skill.transform((editor) => {
      for (const skill of run(readSkills).values()) {
        editor.add(skill);
      }
    });

    yield* ctx.tool.transform((editor) => editor.add(compactSessionTool(input => ctx.session.compact(input))));
  }),
});
