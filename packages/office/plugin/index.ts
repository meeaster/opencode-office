// What every office needs from OpenCode, for every session in any folder of the office:
//
// - the office's guidance for the session's folder, from instructions.ts, which `office
//   instructions [folder]` also runs. It is attached as a session instruction entry, refreshed on
//   each prompt, so it follows office.yaml and reaches every provider (claude-agent included);
// - every skill in this package's skills/ directory;
// - the `office-executor` MCP server, the office's Executor;
// - the text the office's packages add to every session (`office instructions --packages`), once per session;
// - the `compact_session` tool, from compact-session.ts, which compacts the session calling it;
// - none of the skills in the folders the office's `ignore_claude_synced_skills` and `ignore_skill_folders` settings name.
//
// The office package is built into the `office` tool, which bundles this plugin with what it
// imports into the one index.js delivered to OpenCode, leaving `effect` and `@opencode/plugin` to
// OpenCode; `office sync` restores that copy. OpenCode gives a plugin no platform services, so its
// file reads are Node's, inside named Effects.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Config, Deferred, Effect, Option, Queue, Ref, Result, Schema, Scope, Semaphore, Stream } from "effect";
import { type Mcp, Plugin, Skill } from "@opencode/plugin/effect";
import type { Registration } from "@opencode/plugin/effect/registration";
import { officeRootAt, officeRootOf, watchAppliedSettingsAs, watchPackageFolder } from "@office/sdk/applied-settings";
import { compactSessionTool } from "./compact-session.ts";
import { expandFolder, ignoredFolders, inFolders } from "./ignored-skills.ts";
import { officeInstructions } from "./instructions.ts";
import { packageText } from "./package-text.ts";

class OfficeFileError extends Schema.TaggedError<OfficeFileError>()("OfficeFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

/** The skill-folder settings, as `office sync` applies them with their defaults. */
const Settings = Schema.Struct({ ignore_claude_synced_skills: Schema.Boolean, ignore_skill_folders: Schema.Array(Schema.String) });

type Settings = typeof Settings.Type;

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

  if (header === null) return yield* new OfficeFileError({ path, message: `${path} has no front matter` });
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

/**
 * The office's Executor address or key, which `office up` writes to the gitignored
 * `.opencode/office-executor.url` and `.opencode/office-executor.token`, with Executor's published
 * loopback address.
 */
const executorValue = Effect.fn("office.executorValue")(function* (office: string, file: string) {
  const path = join(office, ".opencode", file);

  return yield* Effect.try({ try: () => existsSync(path) ? readFileSync(path, "utf8").trim() || undefined : undefined, catch: error => new OfficeFileError({ path, message: errorMessage(error) }) });
});

/** The office-executor server, or none before `office up` has written an address. */
const executorServer = Effect.fn("office.executorServer")(function* (office: string) {
  const url = yield* executorValue(office, "office-executor.url");
  const token = (yield* executorValue(office, "office-executor.token")) ?? "";

  // Browser elicitation turns approvals into links for the user.
  return url === undefined ? Option.none<Mcp.ServerConfig>() : Option.some<Mcp.ServerConfig>({ type: "remote", url: `${url}/mcp?elicitation_mode=browser`, oauth: false, headers: { Authorization: `Bearer ${token}` } });
});

export default Plugin.define({
  id: "office",
  effect: ctx => Effect.gen(function* () {
    const settingsOffice = yield* Effect.orDie(officeRootOf(dirname(fileURLToPath(import.meta.url))));
    const skillsDir = join(settingsOffice, ".office/packages/office/skills");
    const office = Option.getOrUndefined(yield* officeRootAt(ctx.location.directory));
    // Node's homedir() is HOME when it is set.
    const home = yield* Config.String("HOME").pipe(Effect.orElseSucceed(() => homedir()));
    const scope = yield* Effect.scope;
    // OpenCode calls a transform synchronously; its reads run there, logging through OpenCode's logger.
    const run = Effect.runSyncWith(yield* Effect.context<never>());

    // The skill-folder settings as `office sync` last applied them; until a sync has applied them,
    // the Claude app's folder is ignored.
    const settings = yield* Ref.make(Option.none<Settings>());
    const registered = yield* Deferred.make<void>();
    const reload = Effect.when(ctx.skill.reload(), Deferred.isDone(registered));

    // The setting as the next `office sync` applies it takes effect at once, a folder taken out of
    // it included; another package's settings reload nothing.
    if (office !== undefined) {
      const read = yield* Deferred.make<void>();

      yield* watchAppliedSettingsAs(settingsOffice, "office", Settings).pipe(
        Stream.runForEach(result => Result.match(result, {
          onFailure: error => Effect.logError(`office plugin: cannot read the applied settings: ${error.message}`),
          onSuccess: next => Ref.set(settings, Option.some(next)).pipe(Effect.andThen(reload)),
        }).pipe(Effect.andThen(Deferred.succeed(read, undefined)))),
        Effect.catch(error => Effect.logError(`office plugin: stopped following the applied settings: ${error.message}`)),
        Effect.ensuring(Deferred.succeed(read, undefined)),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.await(read);
    }

    // The text last attached to each session, so an unchanged text isn't announced again.
    const attached = new Map<string, string>();

    // One instance per session folder, so the guidance is scoped to that folder.
    yield* ctx.session.hook("prompt", ({ sessionID }) => officeInstructions(ctx.location.directory).pipe(
      Effect.flatMap(text => text === "" || attached.get(sessionID) === text
        ? Effect.void
        : ctx.session.instructions.entry.put({ sessionID, key: "office", value: text }).pipe(Effect.andThen(Effect.sync(() => attached.set(sessionID, text))))),
      Effect.catch(error => Effect.logError(`office plugin: cannot attach the office's guidance: ${errorMessage(error)}`)),
    ));

    // Which loaded skills the office's skill-folder settings hide: those whose file is in one of its
    // folders, as the settings are when they're asked.
    const hidden = (skills: readonly { id: string; path: string }[]) => Effect.gen(function* () {
      if (office === undefined) return [];

      const folders = ignoredFolders(Option.getOrUndefined(yield* Ref.get(settings))).map((folder) => expandFolder(folder, home, office));

      if (folders.length === 0) return [];

      const inside = yield* Effect.forEach(skills, skill => inFolders(folders, skill.path));

      return skills.flatMap((skill, index) => inside[index] ? [skill.id] : []);
    });

    // OpenCode applies skill transforms in the order they were registered, on every load of the
    // skills, and reads the global and compatibility skill folders in plugins of its own that
    // register after this one. So the removal is registered again, last, whenever a skill it should
    // have removed is still listed: once after startup, and again should a later registration ever
    // follow it. From then on it runs on each load, which OpenCode starts when a folder changes.
    const removal = yield* Ref.make(Option.none<Registration>());
    const lastHidden = yield* Ref.make<readonly string[]>([]);
    // The prompt hook and the check after a load can ask at once; one registers at a time.
    const removing = yield* Semaphore.make(1);

    const removeIgnored = Effect.gen(function* () {
      if ((yield* hidden((yield* ctx.skill.list()).data)).length === 0) return;

      const earlier = yield* Ref.get(removal);
      const next = yield* ctx.skill.transform((editor) => {
        const ids = run(hidden(editor.list()).pipe(Effect.tap(ids => Ref.set(lastHidden, ids))));

        for (const id of ids) editor.remove(id);
      }).pipe(Scope.provide(scope));

      yield* Ref.set(removal, Option.some(next));
      if (Option.isSome(earlier)) yield* earlier.value.dispose;
    }).pipe(
      removing.withPermits(1),
      Effect.catch(error => Effect.logError(`office plugin: skills in ignored folders may still be listed: ${errorMessage(error)}`)),
    );

    // One check after each load of the skills, once the load has finished: a load asks for it
    // synchronously, and checks asked for before the last one ran are one check.
    const loads = yield* Queue.sliding<void>(1);

    if (office !== undefined) {
      yield* Stream.fromQueue(loads).pipe(
        Stream.runForEach(() => removeIgnored),
        Effect.forkScoped({ startImmediately: true }),
      );
    }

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

        if (Option.isSome(skill)) next.set(id, skill.value);
      }

      yield* Ref.set(lastSkills, next);
    }).pipe(
      Effect.catch(error => Effect.logError(`office plugin: cannot list skills: ${error.message}`)),
      Effect.andThen(Ref.get(lastSkills)),
    );

    yield* ctx.skill.transform((editor) => {
      for (const skill of run(readSkills).values()) editor.add(skill);

      if (office !== undefined) Queue.offerUnsafe(loads, undefined);
    });

    yield* ctx.tool.transform((editor) => editor.add(compactSessionTool(input => ctx.session.compact(input))));

    if (office === undefined) return;

    yield* watchPackageFolder(settingsOffice, "office").pipe(
      Stream.runForEach(() => reload),
      Effect.catch(error => Effect.logError(`office plugin: stopped following the package's replacement: ${error.message}`)),
      Effect.forkScoped({ startImmediately: true }),
    );

    // A prompt never starts with one still listed.
    yield* ctx.session.hook("prompt", () => removeIgnored);

    // What packages add to every session, asked once per session as it starts.
    const shared = new Set<string>();

    yield* ctx.session.hook("prompt", ({ sessionID }) => Effect.gen(function* () {
      if (shared.has(sessionID)) return;
      shared.add(sessionID);
      const text = yield* packageText(office);

      if (text !== "") yield* ctx.session.instructions.entry.put({ sessionID, key: "packages", value: text });
    }).pipe(Effect.catch(error => Effect.logError(`office plugin: cannot attach the packages' text: ${errorMessage(error)}`))));

    // Read on each load of the MCP servers. Without an address there is nothing to connect to
    // yet; `office check` says what is missing.
    const lastServer = yield* Ref.make(Option.none<Mcp.ServerConfig>());

    yield* ctx.mcp.transform((editor) => {
      const server = run(executorServer(office).pipe(
        Effect.flatMap(server => Ref.set(lastServer, server)),
        Effect.catch(() => Effect.logError("office plugin: cannot read the Executor connection files")),
        Effect.andThen(Ref.get(lastServer)),
      ));

      if (Option.isSome(server)) editor.set("office-executor", server.value);
    });

    yield* Deferred.succeed(registered, undefined);
  }),
});
