// Connects every session to the office's Doop as the `doop` MCP server, and registers the package's
// doop skill. When the office turns on `executor_app`, sessions reach Doop through the package's
// doop Executor app instead, and this plugin registers no MCP server, so the tools aren't offered
// twice.
//
// Without the app, sessions authenticate with a Doop agent key, which acts as the account that
// minted it on every request. The key lives in the office's `.opencode/doop/agent-key`, which the
// package's seed keeps out of git.
//
// The office bundles it with the applied settings reader into the one index.js an office holds,
// leaving `effect` and `@opencode/plugin` to OpenCode, so it runs with nothing installed.
import { existsSync, readFileSync, watch } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Deferred, Effect, Option, Queue, Ref, Result, Schema, Stream } from "effect";
import { type Mcp, Plugin, Skill } from "@opencode/plugin/effect";
import { officeRootOf, watchAppliedSettingsAs, watchPackageFolder } from "@office/sdk/applied-settings";

class DesignFileError extends Schema.TaggedError<DesignFileError>()("DesignFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const Settings = Schema.Struct({ port: Schema.Number, url: Schema.String, executor_app: Schema.Boolean, oauth: Schema.Boolean });

type Settings = typeof Settings.Type;

const Header = Schema.Struct({ description: Schema.String.check(Schema.makeFilter(text => text.trim() !== "")) });

const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * The address the user's browser opens, and Doop advertises, by the rule the package's compose file
 * and Executor app follow: the url setting; else http://doop.localhost:<port> when sessions sign in
 * to Doop through the Executor app, a name the browser and Executor's container both reach; else
 * http://localhost:<port>.
 */
function browserAddress(settings: Settings): string {
  if (settings.url !== "") return settings.url.replace(/\/+$/, "");

  return settings.executor_app && settings.oauth ? `http://doop.localhost:${settings.port}` : `http://localhost:${settings.port}`;
}

/** The address this OpenCode server reaches Doop at: its published loopback port. */
function serverAddress(settings: Settings): string {
  return `http://localhost:${settings.port}`;
}

const executorConnection =
  "Sessions reach it through Executor: the `doop` app's tools, found with office-executor's search, as described under \"Through Executor\". There is no `doop` MCP server.";

const keyFileConnection = "Sessions reach it as the `doop` MCP server, with the agent key file, as described under \"With the agent key file\".";

/** The skill as OpenCode registers it, with where this office's Doop opens. */
const readSkill = Effect.fn("design.readSkill")(function* (path: string, settings: Settings) {
  const text = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new DesignFileError({ path, message: errorMessage(error) }) });
  const header = frontMatter.exec(text);

  if (header === null) return yield* new DesignFileError({ path, message: `${path} has no front matter` });
  const meta = yield* Effect.try({ try: () => Bun.YAML.parse(header[1]), catch: error => new DesignFileError({ path, message: `${path}: ${errorMessage(error)}` }) }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Header)),
    Effect.mapError(() => new DesignFileError({ path, message: `${path} has no description` })),
  );

  return yield* Schema.decodeUnknownEffect(Skill.Info)({
    id: "doop",
    name: "doop",
    description: meta.description,
    path,
    content: `${text.slice(header[0].length)}\n## This office's Doop\n\nThe user opens it at ${browserAddress(settings)}. ${settings.executor_app ? executorConnection : keyFileConnection}\n`,
  }).pipe(Effect.mapError(error => new DesignFileError({ path, message: error.message })));
});

/** The doop server with the office's agent key, or none: through Executor, or before the user saves a key. */
const readServer = Effect.fn("design.readServer")(function* (keyFile: string, settings: Settings) {
  const key = settings.executor_app ? "" : yield* Effect.try({
    try: () => existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "",
    catch: error => new DesignFileError({ path: keyFile, message: errorMessage(error) }),
  });

  return key === "" ? Option.none<Mcp.ServerConfig>() : Option.some<Mcp.ServerConfig>({ type: "remote", url: `${serverAddress(settings)}/mcp`, oauth: false, headers: { Authorization: `Bearer ${key}` } });
});

/** Each change to the agent key in `keyDir`; the watcher closes with the stream's scope. */
function keyChanges(keyDir: string): Stream.Stream<void, DesignFileError> {
  return Stream.callback<void, DesignFileError>(queue => Effect.acquireRelease(
    Effect.try({
      try: () => watch(keyDir, (_event, file) => {
        if (file === "agent-key") Queue.offerUnsafe(queue, undefined);
      }),
      catch: error => new DesignFileError({ path: keyDir, message: `can't watch ${keyDir}: ${errorMessage(error)}` }),
    }),
    watcher => Effect.sync(() => watcher.close()),
  ));
}

export default Plugin.define({
  id: "design",
  effect: ctx => Effect.gen(function* () {
    const office = yield* Effect.orDie(officeRootOf(dirname(fileURLToPath(import.meta.url))));
    const skillFile = join(office, ".office/packages/design/skills/doop/SKILL.md");
    const keyDir = join(office, ".opencode/doop");
    const keyFile = join(keyDir, "agent-key");
    // Without applied settings there is no address to give yet: the skill and server are
    // registered once a sync applies them.
    const settings = yield* Ref.make(Option.none<Settings>());
    const lastSkill = yield* Ref.make(Option.none<Skill.Info>());
    const lastServer = yield* Ref.make(Option.none<Mcp.ServerConfig>());
    const read = yield* Deferred.make<void>();
    const registered = yield* Deferred.make<void>();
    // OpenCode calls a transform synchronously; its reads run there, logging through OpenCode's logger.
    const run = Effect.runSyncWith(yield* Effect.context<never>());
    const reload = Effect.when(Effect.all([ctx.skill.reload(), ctx.mcp.reload()], { concurrency: "unbounded", discard: true }), Deferred.isDone(registered));

    // Only a change to this package's settings reloads, not another package's.
    yield* watchAppliedSettingsAs(office, "design", Settings).pipe(
      Stream.runForEach(result => Result.match(result, {
        onFailure: error => Effect.logError(`design plugin: cannot read the applied settings: ${error.message}`),
        onSuccess: next => Ref.set(settings, Option.some(next)).pipe(Effect.andThen(reload)),
      }).pipe(Effect.andThen(Deferred.succeed(read, undefined)))),
      Effect.catch(error => Effect.logError(`design plugin: stopped following the applied settings: ${error.message}`)),
      Effect.ensuring(Deferred.succeed(read, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    );
    // A new package set can bring new skill text.
    yield* watchPackageFolder(office, "design").pipe(
      Stream.runForEach(() => reload),
      Effect.catch(error => Effect.logError(`design plugin: stopped following the package's replacement: ${error.message}`)),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Deferred.await(read);

    yield* ctx.skill.transform(editor => {
      const skill = run(Effect.flatMap(Ref.get(settings), current => Option.isNone(current)
        ? Effect.succeed(Option.none<Skill.Info>())
        : readSkill(skillFile, current.value).pipe(
          Effect.flatMap(skill => Ref.set(lastSkill, Option.some(skill))),
          Effect.catch(error => Effect.logError(`design plugin: cannot read doop: ${error.message}`)),
          Effect.andThen(Ref.get(lastSkill)),
        )));

      if (Option.isSome(skill)) editor.add(skill.value);
    });

    // Read on each load of the MCP servers. Without a key there is nothing to connect with yet; the
    // skill tells the agent how the user creates one.
    yield* ctx.mcp.transform(editor => {
      const server = run(Effect.flatMap(Ref.get(settings), current => Option.isNone(current)
        ? Effect.succeed(Option.none<Mcp.ServerConfig>())
        : readServer(keyFile, current.value).pipe(
          Effect.flatMap(server => Ref.set(lastServer, server)),
          Effect.catch(() => Effect.logError(`design plugin: cannot read the Doop agent key: ${keyFile}`)),
          Effect.andThen(Ref.get(lastServer)),
        )));

      if (Option.isSome(server)) editor.set("doop", server.value);
    });

    yield* Deferred.succeed(registered, undefined);

    // OpenCode doesn't load its MCP servers again by itself when the key is saved, replaced or
    // deleted, so sessions would wait for a restart. The folder comes from the package's seed.
    if (!(yield* Effect.sync(() => existsSync(keyDir)))) return;

    yield* keyChanges(keyDir).pipe(
      Stream.runForEach(() => ctx.mcp.reload()),
      Effect.catch(error => Effect.logError(`design plugin: ${error.message}`)),
      Effect.forkScoped({ startImmediately: true }),
    );
  }),
});
