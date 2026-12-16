import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Config, Effect, Option, Queue, Ref, Result, Schema, Scope, Semaphore, Stream } from "effect";
import { Plugin, Skill } from "@opencode/plugin/effect";
import type { SkillDomain } from "@opencode/plugin/effect/skill";
import type { Location } from "@opencode/plugin/effect";
import type { Registration } from "@opencode/plugin/effect/registration";
import { officeRootAt, officeRootOf, packageFolderOf, readAppliedSettingsAs } from "@office/core/sdk/applied-settings";
import { expandFolder, ignoredFolders, inFolders } from "./ignored-skills.ts";
import type { ExploreHost } from "./explore.ts";
import { explore } from "./explore.ts";

const SkillSettings = Schema.Struct({ ignore_claude_synced_skills: Schema.Boolean, ignore_skill_folders: Schema.Array(Schema.String) });

class SkillFileError extends Schema.TaggedError<SkillFileError>()("SkillFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const FrontMatter = Schema.Struct({ description: Schema.String.check(Schema.makeFilter(text => text.trim() !== "")) });

const decodeFrontMatter = Schema.decodeUnknownResult(FrontMatter);

const readSkill = Effect.fn("opencode.readSkill")(function* (id: string, path: string) {
  const text = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new SkillFileError({ path, message: error instanceof Error ? error.message : String(error) }) });
  const header = frontMatter.exec(text);
  const description = header ? Result.getOrUndefined(Result.try(() => Bun.YAML.parse(header[1])).pipe(Result.flatMap(decodeFrontMatter), Result.map(meta => meta.description))) : undefined;

  if (!header || description === undefined) {
    return yield* new SkillFileError({ path, message: `${path} needs front matter with a description` });
  }

  return yield* Schema.decodeUnknownEffect(Skill.Info)({ id, name: id, description, path, content: text.slice(header[0].length) }).pipe(
    Effect.mapError(error => new SkillFileError({ path, message: error.message })),
  );
});

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host extends ExploreHost {
  readonly location: Pick<Location.Info, "directory">;
  readonly skill: Pick<SkillDomain, "transform" | "list">;
}

export default Plugin.define({
  id: "opencode",
  effect: (ctx: Host) => Effect.gen(function* () {
    const folder = yield* Effect.orDie(packageFolderOf(import.meta.dirname, "opencode"));
    const run = Effect.runSyncWith(yield* Effect.context<never>());

    for (const id of ["opencode-plugin", "opencode-sessions"]) {
      const path = join(folder, "skills", id, "SKILL.md");
      const last = yield* Ref.make(Option.none<Skill.Info>());

      yield* ctx.skill.transform(editor => {
        const skill = run(readSkill(id, path).pipe(
          Effect.flatMap(read => Ref.set(last, Option.some(read))),
          Effect.catch(error => Effect.logError(`opencode plugin: cannot read ${id}: ${error.message}`)),
          Effect.andThen(Ref.get(last)),
        ));

        if (Option.isSome(skill)) {
          editor.add(skill.value);
        }
      });
    }

    const office = yield* officeRootAt(ctx.location.directory);
    if (Option.isNone(office)) {
      return;
    }

    yield* explore(ctx);

    const root = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    const settings = yield* Effect.orDie(readAppliedSettingsAs(root, "opencode", SkillSettings));
    const home = yield* Config.String("HOME").pipe(Effect.orElseSucceed(() => homedir()));
    const folders = ignoredFolders(settings).map(folder => expandFolder(folder, home, office.value));

    if (folders.length === 0) {
      return;
    }

    const scope = yield* Effect.scope;
    const hidden = (skills: ReadonlyArray<Skill.Info>) => Effect.gen(function* () {
      const inside = yield* Effect.forEach(skills, skill => inFolders(folders, skill.path));

      return skills.flatMap((skill, index) => inside[index] ? [skill.id] : []);
    });

    // OpenCode applies skill transforms in the order they were registered, on every load of the
    // skills, and reads the global and compatibility skill folders in plugins of its own that
    // register after this one. So the removal is registered again, last, whenever a skill it should
    // have removed is still listed: once after startup, and again should a later registration ever
    // follow it. From then on it runs on each load, which OpenCode starts when a folder changes.
    const removal = yield* Ref.make(Option.none<Registration>());
    // The prompt hook and the check after a load can ask at once; one registers at a time.
    const removing = yield* Semaphore.make(1);

    const removeIgnored = Effect.gen(function* () {
      if ((yield* hidden((yield* ctx.skill.list()).data)).length === 0) {
        return;
      }

      const earlier = yield* Ref.get(removal);
      const next = yield* ctx.skill.transform((editor) => {
        const ids = run(hidden(editor.list()));

        for (const id of ids) {
          editor.remove(id);
        }
      }).pipe(Scope.provide(scope));

      yield* Ref.set(removal, Option.some(next));
      if (Option.isSome(earlier)) {
        yield* earlier.value.dispose;
      }
    }).pipe(
      removing.withPermits(1),
      Effect.catch(error => Effect.logError(`opencode plugin: skills in ignored folders may still be listed: ${error instanceof Error ? error.message : String(error)}`)),
    );

    // One check after each load of the skills, once the load has finished: a load asks for it
    // synchronously, and checks asked for before the last one ran are one check.
    const loads = yield* Queue.sliding<void>(1);

    yield* Stream.fromQueue(loads).pipe(
      Stream.runForEach(() => removeIgnored),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* ctx.skill.transform(() => { Queue.offerUnsafe(loads, undefined); });
    yield* ctx.session.hook("prompt", () => removeIgnored);
  }),
});
