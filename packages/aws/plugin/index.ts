// Registers the package's floci skill in every session, with where this office's Floci answers.
// Setup registers this plugin only while the emulator is on, so it never runs without Floci.
//
// The office bundles it with the applied settings reader into the one index.js an office holds,
// leaving `effect` and `@opencode/plugin` to OpenCode, so it runs with nothing installed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Deferred, Effect, Option, Ref, Result, Schema, Stream } from "effect";
import { Plugin, Skill } from "@opencode/plugin/effect";
import type { SkillDomain } from "@opencode/plugin/effect/skill";
import { officeRootOf, packageFolderOf, watchAppliedSettingsAs, watchPackageFolder } from "@office/core/sdk/applied-settings";

class SkillFileError extends Schema.TaggedError<SkillFileError>()("SkillFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const Settings = Schema.Struct({ port: Schema.Number, ui_port: Schema.Number, storage: Schema.String });

type Settings = typeof Settings.Type;

const Header = Schema.Struct({ description: Schema.String.check(Schema.makeFilter(text => text.trim() !== "")) });

const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * The AWS endpoint: localhost.floci.io resolves to loopback (the published port) in public DNS,
 * and to the floci service on the compose network, where Floci listens on the same port.
 */
function endpoint(settings: Settings): string {
  return `http://localhost.floci.io:${settings.port}`;
}

/** The console: its loopback port under a *.localhost name, which browsers resolve themselves. */
function consoleAddress(settings: Settings): string {
  return `http://floci.localhost:${settings.ui_port}`;
}

/** The skill as OpenCode registers it, with this office's addresses. */
const readSkill = Effect.fn("aws.readSkill")(function* (path: string, settings: Settings) {
  const text = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new SkillFileError({ path, message: errorMessage(error) }) });
  const header = frontMatter.exec(text);

  if (header === null) {
    return yield* new SkillFileError({ path, message: `${path} has no front matter` });
  }
  const meta = yield* Effect.try({ try: () => Bun.YAML.parse(header[1]), catch: error => new SkillFileError({ path, message: `${path}: ${errorMessage(error)}` }) }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Header)),
    Effect.mapError(() => new SkillFileError({ path, message: `${path} has no description` })),
  );
  const kept = settings.storage === "memory" ? "State lives in memory: a restart of Floci starts empty." : `State is kept across restarts (storage mode ${settings.storage}).`;

  return yield* Schema.decodeUnknownEffect(Skill.Info)({
    id: "floci",
    name: "floci",
    description: meta.description,
    path,
    content: `${text.slice(header[0].length)}\n## This office's Floci\n\n- Endpoint: ${endpoint(settings)}\n- Console: ${consoleAddress(settings)}\n- ${kept}\n`,
  }).pipe(Effect.mapError(error => new SkillFileError({ path, message: error.message })));
});

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly skill: Pick<SkillDomain, "transform" | "reload">;
}

export default Plugin.define({
  id: "aws",
  effect: (ctx: Host) => Effect.gen(function* () {
    const folder = yield* Effect.orDie(packageFolderOf(import.meta.dirname, "aws"));
    const office = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    const path = join(folder, "skills/floci/SKILL.md");
    // Without applied settings there is no address to give yet: the skill is registered once a
    // sync applies them.
    const settings = yield* Ref.make(Option.none<Settings>());
    const last = yield* Ref.make(Option.none<Skill.Info>());
    const read = yield* Deferred.make<void>();
    const registered = yield* Deferred.make<void>();
    // OpenCode calls a transform synchronously; its reads run there, logging through OpenCode's logger.
    const run = Effect.runSyncWith(yield* Effect.context<never>());
    const reload = Effect.when(ctx.skill.reload(), Deferred.isDone(registered));

    // Only a change to this package's settings reloads the skill, not another package's.
    yield* watchAppliedSettingsAs(office, "aws", Settings).pipe(
      Stream.runForEach(result => Result.match(result, {
        onFailure: error => Effect.logError(`aws plugin: cannot read the applied settings: ${error.message}`),
        onSuccess: next => Ref.set(settings, Option.some(next)).pipe(Effect.andThen(reload)),
      }).pipe(Effect.andThen(Deferred.succeed(read, undefined)))),
      Effect.catch(error => Effect.logError(`aws plugin: stopped following the applied settings: ${error.message}`)),
      Effect.ensuring(Deferred.succeed(read, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    );
    // A new package set can bring new skill text.
    yield* watchPackageFolder(office, "aws").pipe(
      Stream.runForEach(() => reload),
      Effect.catch(error => Effect.logError(`aws plugin: stopped following the package's replacement: ${error.message}`)),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Deferred.await(read);

    yield* ctx.skill.transform(editor => {
      const skill = run(Effect.flatMap(Ref.get(settings), current => Option.isNone(current)
        ? Effect.succeed(Option.none<Skill.Info>())
        : readSkill(path, current.value).pipe(
          Effect.flatMap(skill => Ref.set(last, Option.some(skill))),
          Effect.catch(error => Effect.logError(`aws plugin: cannot read floci: ${error.message}`)),
          Effect.andThen(Ref.get(last)),
        )));

      if (Option.isSome(skill)) {
        editor.add(skill.value);
      }
    });

    yield* Deferred.succeed(registered, undefined);
  }),
});
