// Gives every session of the office its Executor: the `office-executor` MCP server, from executor.ts,
// and the `executor` skill, from the package's skills/, on how to change, deploy and reach the
// office's apps; and the office's Executor apps: its own executor-apps/ as they are now, the apps
// packages contributed at the last sync and the catalog apps the applied settings list. The text is
// read again on each prompt and written to the session's `executor` instruction entry when it
// differs from what the session holds, which may be from before a restart; it is removed once there
// are no apps or the package is deselected.
//
// The office bundles it with the applied settings reader into the one index.js an office holds,
// leaving `effect` and `@opencode/plugin` to OpenCode.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, Ref, Schema } from "effect";
import { Plugin, Skill } from "@opencode/plugin/effect";
import type { Location } from "@opencode/plugin/effect";
import type { MCPDomain } from "@opencode/plugin/effect/mcp";
import type { SessionDomain } from "@opencode/plugin/effect/session";
import type { SkillDomain } from "@opencode/plugin/effect/skill";
import { officeRootAt, officeRootOf, packageFolderOf, readAppliedSettingsAs } from "@office/core/sdk/applied-settings";
import { sessionText } from "../session.ts";
import { settingsSchema } from "../settings.ts";
import { serveExecutor } from "./executor.ts";

class SkillFileError extends Schema.TaggedError<SkillFileError>()("SkillFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const Header = Schema.Struct({ description: Schema.String.check(Schema.makeFilter(text => text.trim() !== "")) });

const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

type Settings = typeof settingsSchema.Type;

type Applied = { readonly state: "unread" } | { readonly state: "withdrawn" } | { readonly state: "applied"; readonly settings: Settings };

type SessionID = Parameters<Plugin.Context["session"]["instructions"]["entry"]["list"]>[0]["sessionID"];

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The package's `executor` skill as OpenCode registers it. */
const readSkill = Effect.fn("executor.readSkill")(function* (path: string) {
  const text = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new SkillFileError({ path, message: errorMessage(error) }) });
  const header = frontMatter.exec(text);

  if (header === null) {
    return yield* new SkillFileError({ path, message: `${path} has no front matter` });
  }
  const meta = yield* Effect.try({ try: () => Bun.YAML.parse(header[1]), catch: error => new SkillFileError({ path, message: `${path}: ${errorMessage(error)}` }) }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Header)),
    Effect.mapError(() => new SkillFileError({ path, message: `${path} has no description` })),
  );

  return yield* Schema.decodeUnknownEffect(Skill.Info)({ id: "executor", name: "executor", description: meta.description, path, content: text.slice(header[0].length) }).pipe(
    Effect.mapError(error => new SkillFileError({ path, message: error.message })),
  );
});

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly location: Pick<Location.Info, "directory">;
  readonly skill: Pick<SkillDomain, "transform">;
  readonly mcp: Pick<MCPDomain, "transform" | "reload">;
  readonly session: Pick<SessionDomain, "hook"> & { readonly instructions: { readonly entry: Pick<SessionDomain["instructions"]["entry"], "list" | "put" | "remove"> } };
}

export default Plugin.define({
  id: "executor",
  effect: (ctx: Host) => Effect.gen(function* () {
    const office = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    const skillPath = join(yield* Effect.orDie(packageFolderOf(import.meta.dirname, "executor")), "skills/executor/SKILL.md");
    // OpenCode calls a transform synchronously; its reads run there, logging through OpenCode's logger.
    const run = Effect.runSyncWith(yield* Effect.context<never>());
    // Read on each load of the skills; a skill that can't be read keeps its last good copy.
    const lastSkill = yield* Ref.make(Option.none<Skill.Info>());
    // Unread until a read succeeds; withdrawn once the last sync deselected the package.
    const applied = yield* Ref.make<Applied>({ state: "unread" });
    // What each session's stored entry holds (undefined for none), once read or written here.
    const stored = new Map<string, string | undefined>();

    // The settings the last sync applied; any other failed read keeps the last good ones.
    const current = readAppliedSettingsAs(office, "executor", settingsSchema).pipe(
      Effect.flatMap(settings => Ref.set(applied, { state: "applied", settings })),
      Effect.catchTag("AppliedSettingsError", error => error.problem === "missing-package" ? Ref.set(applied, { state: "withdrawn" }) : Effect.fail(error)),
      Effect.catch(error => Effect.logError(`executor plugin: cannot read the applied settings: ${error.message}`)),
      Effect.andThen(Ref.get(applied)),
    );

    // A session this plugin hasn't seen may hold an entry from before a restart, or its parent's.
    const storedEntry = (sessionID: SessionID) => stored.has(sessionID)
      ? Effect.succeed(stored.get(sessionID))
      : Effect.map(ctx.session.instructions.entry.list({ sessionID }), entries => {
        const value = entries.find(entry => entry.key === "executor")?.value;

        return typeof value === "string" ? value : undefined;
      });

    yield* ctx.session.hook("prompt", ({ sessionID }) => Effect.gen(function* () {
      const now = yield* current;

      if (now.state === "unread") {
        return;
      }
      const text = now.state === "withdrawn" ? "" : yield* sessionText(office, now.settings.catalog_apps, now.settings.catalog_only_context);
      const wanted = text === "" ? undefined : text;

      if ((yield* storedEntry(sessionID)) !== wanted) {
        yield* wanted === undefined
          ? ctx.session.instructions.entry.remove({ sessionID, key: "executor" })
          : ctx.session.instructions.entry.put({ sessionID, key: "executor", value: wanted });
      }

      stored.set(sessionID, wanted);
    }).pipe(Effect.catch(error => Effect.logError(`executor plugin: cannot list the Executor apps: ${errorMessage(error)}`))));

    yield* ctx.skill.transform((editor) => {
      const skill = run(readSkill(skillPath).pipe(
        Effect.flatMap(skill => Ref.set(lastSkill, Option.some(skill))),
        Effect.catch(error => Effect.logError(`executor plugin: cannot read the executor skill: ${error.message}`)),
        Effect.andThen(Ref.get(lastSkill)),
      ));

      if (Option.isSome(skill)) {
        editor.add(skill.value);
      }
    });

    // Only a session folder inside an office gets that office's Executor, whatever the apps.
    const served = yield* officeRootAt(ctx.location.directory);

    if (Option.isSome(served)) {
      yield* serveExecutor(ctx.mcp, served.value);
    }
  }),
});
