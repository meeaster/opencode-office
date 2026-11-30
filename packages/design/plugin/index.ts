// Registers the package's doop skill, and while `opencode_mcp` is on (by default, the opposite of
// `executor_app`) connects every session to the office's Doop as the `doop` MCP server. Sessions
// reach Doop through the package's doop Executor app while `executor_app` is on; the skill names the
// routes that are on.
//
// The `doop` MCP server authenticates with a Doop agent key, which acts as the account that minted
// it on every request. The key comes from the server's `DOOP_AGENT_KEY`, which a managed server gets
// from the office's encrypted server secrets, else from the office's `.opencode/doop/agent-key`,
// which the package's seed keeps out of git. The key never reaches a log or an error message.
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

const Settings = Schema.Struct({ port: Schema.Number, url: Schema.String, executor_app: Schema.Boolean, opencode_mcp: Schema.optionalKey(Schema.Boolean), oauth: Schema.Boolean });

type Settings = typeof Settings.Type;

/** Whether OpenCode registers the `doop` MCP server: `opencode_mcp`, by default the opposite of `executor_app`. */
const direct = (settings: Settings) => settings.opencode_mcp ?? !settings.executor_app;

/** The agent key in the server's environment, which wins over the key file; empty when unset. */
const environmentKey = () => (process.env.DOOP_AGENT_KEY ?? "").trim();

const environmentSource =
  "This office gives the `doop` MCP server its agent key in the OpenCode server's environment (`DOOP_AGENT_KEY`, from the office's encrypted server secrets), which wins over `.opencode/doop/agent-key`. When the server's tools are missing or the key stops working, the user replaces the key in the encrypted server secrets and restarts the OpenCode server, as the design package's README describes; saving the key file changes nothing.";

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

const bothConnection =
  "Sessions reach it two ways: as the `doop` MCP server, with the agent key file, and through Executor, as the `doop` app's tools; both are described below. Use the `doop` MCP server's tools when this session has them: they are called directly, without Executor's search and approvals. Use the Executor app when the server has no tools and the user doesn't want to save a key, or when they ask for it. Keep to one of them within a task: they may connect different Doop accounts, and Doop attributes edits to the account that made them.";

const noConnection =
  "This office connects no sessions to it: there is no `doop` MCP server and no `doop` Executor app, so this session has no Doop tools. The user designs in the browser. To give sessions the tools, the office turns on `opencode_mcp` (the `doop` MCP server, with an agent key file) or `executor_app` (the `doop` Executor app, with the executor package) in the design package's settings in office.yaml, and runs office sync.";

/** How this office's sessions reach Doop, and the skill's sections for routes that are off, which it leaves out. */
function route(settings: Settings): { connection: string; omit: readonly string[] } {
  if (direct(settings) && settings.executor_app) return { connection: bothConnection, omit: [] };
  if (direct(settings)) return { connection: keyFileConnection, omit: ["Through Executor"] };
  if (settings.executor_app) return { connection: executorConnection, omit: ["With the agent key file"] };

  return { connection: noConnection, omit: ["Using it", "With the agent key file", "Through Executor"] };
}

/** What the skill says of how sessions reach this office's Doop, with the key's source when it is the environment. */
function connection(settings: Settings): string {
  return direct(settings) && environmentKey() !== "" ? `${route(settings).connection} ${environmentSource}` : route(settings).connection;
}

/** `body` without its `## ` sections titled in `omit`. */
function withoutSections(body: string, omit: readonly string[]): string {
  return body.split(/(?=^## )/m).filter(part => !omit.some(title => part.startsWith(`## ${title}\n`) || part.startsWith(`## ${title}\r\n`))).join("");
}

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
    content: `${withoutSections(text.slice(header[0].length), route(settings).omit).trimEnd()}\n\n## This office's Doop\n\nThe user opens it at ${browserAddress(settings)}. ${connection(settings)}\n`,
  }).pipe(Effect.mapError(error => new DesignFileError({ path, message: error.message })));
});

/** The doop server with the office's agent key, from the environment or else the file, or none: with `opencode_mcp` off, or before the user saves a key. */
const readServer = Effect.fn("design.readServer")(function* (keyFile: string, settings: Settings) {
  if (!direct(settings)) return Option.none<Mcp.ServerConfig>();
  const key = environmentKey() || (yield* Effect.try({
    try: () => existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "",
    catch: error => new DesignFileError({ path: keyFile, message: errorMessage(error) }),
  }));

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
