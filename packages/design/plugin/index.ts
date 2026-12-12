// Registers the package's doop skill, and while `opencode_mcp` is on (by default, the opposite of
// `executor_app`) connects every session to the office's Doop as the `doop` MCP server. Sessions
// reach Doop through the package's doop Executor app while `executor_app` is on; the skill names the
// routes that are on.
//
// The `doop` MCP server authenticates with a Doop agent key, which acts as the account that minted
// it on every request. The owner stores it encrypted in the office with `office secrets set design
// DOOP_AGENT_KEY`; the plugin decrypts it with `readSecret` when it loads and each time the encrypted
// file changes, and serves the value it holds. The key never reaches a log or an error message.
//
// The office bundles it with the applied settings and secrets readers into the one index.js an
// office holds, leaving `effect` and `@opencode/plugin` to OpenCode, so it runs with nothing installed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Deferred, Effect, Option, Redacted, Ref, Result, Schema, Semaphore, Stream } from "effect";
import { Plugin, Skill } from "@opencode/plugin/effect";
import type { Mcp } from "@opencode/plugin/effect";
import type { SkillDomain } from "@opencode/plugin/effect/skill";
import type { MCPDomain } from "@opencode/plugin/effect/mcp";
import { officeRootOf, packageFolderOf, watchAppliedSettingsAs, watchPackageFolder } from "@office/core/sdk/applied-settings";
import { readSecret, watchSecret } from "@office/core/secrets/applied";
import type { SecretState } from "@office/core/secrets/applied";

class DesignFileError extends Schema.TaggedError<DesignFileError>()("DesignFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const Settings = Schema.Struct({ port: Schema.Number, url: Schema.String, executor_app: Schema.Boolean, opencode_mcp: Schema.optionalKey(Schema.Boolean), oauth: Schema.Boolean });

type Settings = typeof Settings.Type;

/** Whether OpenCode registers the `doop` MCP server: `opencode_mcp`, by default the opposite of `executor_app`. */
const direct = (settings: Settings) => settings.opencode_mcp ?? !settings.executor_app;

const agentKey = { package: "design", name: "DOOP_AGENT_KEY" } as const;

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
  if (settings.url !== "") {
    return settings.url.replace(/\/+$/, "");
  }

  return settings.executor_app && settings.oauth ? `http://doop.localhost:${settings.port}` : `http://localhost:${settings.port}`;
}

/** The address this OpenCode server reaches Doop at: its published loopback port. */
function serverAddress(settings: Settings): string {
  return `http://localhost:${settings.port}`;
}

const executorConnection =
  "Sessions reach it through Executor: the `doop` app's tools, found with office-executor's search, as described under \"Through Executor\". There is no `doop` MCP server.";

const keyConnection = "Sessions reach it as the `doop` MCP server, with the agent key the office keeps encrypted, as described under \"With the agent key\".";

const bothConnection =
  "Sessions reach it two ways: as the `doop` MCP server, with the agent key the office keeps encrypted, and through Executor, as the `doop` app's tools; both are described below. Use the `doop` MCP server's tools when this session has them: they are called directly, without Executor's search and approvals. Use the Executor app when the server has no tools and the user doesn't want to save a key, or when they ask for it. Keep to one of them within a task: they may connect different Doop accounts, and Doop attributes edits to the account that made them.";

const noConnection =
  "This office connects no sessions to it: there is no `doop` MCP server and no `doop` Executor app, so this session has no Doop tools. The user designs in the browser. To give sessions the tools, the office turns on `opencode_mcp` (the `doop` MCP server, with an agent key) or `executor_app` (the `doop` Executor app, with the executor package) in the design package's settings in office.ts, and runs office sync.";

interface Route {
  readonly connection: string;
  readonly omit: ReadonlyArray<string>;
}

/** How this office's sessions reach Doop, and the skill's sections for routes that are off, which it leaves out. */
function route(settings: Settings): Route {
  if (direct(settings) && settings.executor_app) {
    return { connection: bothConnection, omit: [] };
  }
  if (direct(settings)) {
    return { connection: keyConnection, omit: ["Through Executor"] };
  }
  if (settings.executor_app) {
    return { connection: executorConnection, omit: ["With the agent key"] };
  }

  return { connection: noConnection, omit: ["Using it", "With the agent key", "Through Executor"] };
}

const missingKey =
  "The agent key isn't provided yet, so there is no `doop` MCP server: the user stores one with `office secrets set design DOOP_AGENT_KEY` in their own terminal, as described under \"With the agent key\".";

/** What the skill says of the agent key while the server has none to connect with. */
function keyNote(key: SecretState): string {
  if (key.state === "missing") {
    return ` ${missingKey}`;
  }

  if (key.state === "locked") {
    return ` The office keeps the agent key, but it can't be decrypted here (${key.reason}), so there is no \`doop\` MCP server. Don't ask for the key: the user gives this machine an age identity the office's encrypted secrets are encrypted to (see "Portable secrets" in the office README), and the tools arrive once it decrypts.`;
  }

  return "";
}

/** What the skill says of how sessions reach this office's Doop, and of the agent key while it is missing or locked. */
function connection(settings: Settings, key: SecretState): string {
  return direct(settings) ? `${route(settings).connection}${keyNote(key)}` : route(settings).connection;
}

/** `body` without its `## ` sections titled in `omit`. */
function withoutSections(body: string, omit: ReadonlyArray<string>): string {
  return body.split(/(?=^## )/m).filter(part => !omit.some(title => part.startsWith(`## ${title}\n`) || part.startsWith(`## ${title}\r\n`))).join("");
}

/** The skill as OpenCode registers it, with where this office's Doop opens. */
const readSkill = Effect.fn("design.readSkill")(function* (path: string, settings: Settings, key: SecretState) {
  const text = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new DesignFileError({ path, message: errorMessage(error) }) });
  const header = frontMatter.exec(text);

  if (header === null) {
    return yield* new DesignFileError({ path, message: `${path} has no front matter` });
  }
  const meta = yield* Effect.try({ try: () => Bun.YAML.parse(header[1]), catch: error => new DesignFileError({ path, message: `${path}: ${errorMessage(error)}` }) }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Header)),
    Effect.mapError(() => new DesignFileError({ path, message: `${path} has no description` })),
  );

  return yield* Schema.decodeUnknownEffect(Skill.Info)({
    id: "doop",
    name: "doop",
    description: meta.description,
    path,
    content: `${withoutSections(text.slice(header[0].length), route(settings).omit).trimEnd()}\n\n## This office's Doop\n\nThe user opens it at ${browserAddress(settings)}. ${connection(settings, key)}\n`,
  }).pipe(Effect.mapError(error => new DesignFileError({ path, message: error.message })));
});

/** The doop server with the office's agent key, or none: with `opencode_mcp` off, or without a key to connect with. */
function server(settings: Settings, key: SecretState): Option.Option<Mcp.ServerConfig> {
  if (!direct(settings) || key.state !== "ready") {
    return Option.none();
  }

  return Option.some({ type: "remote", url: `${serverAddress(settings)}/mcp`, oauth: false, headers: { Authorization: `Bearer ${Redacted.value(key.value).trim()}` } });
}

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly skill: Pick<SkillDomain, "transform" | "reload">;
  readonly mcp: Pick<MCPDomain, "transform" | "reload">;
}

export default Plugin.define({
  id: "design",
  effect: (ctx: Host) => Effect.gen(function* () {
    const folder = yield* Effect.orDie(packageFolderOf(import.meta.dirname, "design"));
    const office = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    const skillFile = join(folder, "skills/doop/SKILL.md");
    // Without applied settings there is no address to give yet: the skill and server are
    // registered once a sync applies them.
    const settings = yield* Ref.make(Option.none<Settings>());
    const key = yield* Ref.make<SecretState>({ state: "missing" });
    const lastSkill = yield* Ref.make(Option.none<Skill.Info>());
    const read = yield* Deferred.make<void>();
    const keyRead = yield* Deferred.make<void>();
    const registered = yield* Deferred.make<void>();
    const reading = yield* Semaphore.make(1);
    // OpenCode calls a transform synchronously; its reads run there, logging through OpenCode's logger.
    const run = Effect.runSyncWith(yield* Effect.context<never>());
    const reload = Effect.when(Effect.all([ctx.skill.reload(), ctx.mcp.reload()], { concurrency: "unbounded", discard: true }), Deferred.isDone(registered));

    // Decrypting waits for SOPS, so it happens here, not in the transforms, which serve what it read.
    // A read while the direct route is off decrypts nothing.
    const refreshKey = reading.withPermits(1)(Effect.gen(function* () {
      const current = yield* Ref.get(settings);
      const next: SecretState = Option.isSome(current) && direct(current.value) ? yield* readSecret(office, agentKey) : { state: "missing" };
      const previous = yield* Ref.getAndSet(key, next);

      if (next.state === "locked" && (previous.state !== "locked" || previous.reason !== next.reason)) {
        yield* Effect.logError(`design plugin: the Doop agent key can't be read: ${next.reason}`);
      }

      if (next.state !== previous.state || next.state === "ready") {
        yield* reload;
      }
    }));

    // Only a change to this package's settings reloads, not another package's.
    yield* watchAppliedSettingsAs(office, "design", Settings).pipe(
      Stream.runForEach(result => Result.match(result, {
        onFailure: error => Effect.logError(`design plugin: cannot read the applied settings: ${error.message}`),
        onSuccess: next => Ref.set(settings, Option.some(next)).pipe(Effect.andThen(refreshKey), Effect.andThen(reload)),
      }).pipe(Effect.andThen(Deferred.succeed(read, undefined)))),
      Effect.catch(error => Effect.logError(`design plugin: stopped following the applied settings: ${error.message}`)),
      Effect.ensuring(Deferred.succeed(read, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Deferred.await(read);

    // OpenCode doesn't load its MCP servers again by itself when the key is stored, replaced or
    // removed, so sessions would wait for a restart.
    yield* watchSecret(office, "design").pipe(
      Stream.runForEach(() => refreshKey.pipe(Effect.andThen(Deferred.succeed(keyRead, undefined)))),
      Effect.catch(error => Effect.logError(`design plugin: stopped following the encrypted agent key: ${error.message}`)),
      Effect.ensuring(Deferred.succeed(keyRead, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    );
    // A new package set can bring new skill text.
    yield* watchPackageFolder(office, "design").pipe(
      Stream.runForEach(() => reload),
      Effect.catch(error => Effect.logError(`design plugin: stopped following the package's replacement: ${error.message}`)),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Deferred.await(keyRead);

    yield* ctx.skill.transform(editor => {
      const skill = run(Effect.flatMap(Effect.all([Ref.get(settings), Ref.get(key)]), ([current, agent]) => Option.isNone(current)
        ? Effect.succeed(Option.none<Skill.Info>())
        : readSkill(skillFile, current.value, agent).pipe(
          Effect.flatMap(skill => Ref.set(lastSkill, Option.some(skill))),
          Effect.catch(error => Effect.logError(`design plugin: cannot read doop: ${error.message}`)),
          Effect.andThen(Ref.get(lastSkill)),
        )));

      if (Option.isSome(skill)) {
        editor.add(skill.value);
      }
    });

    // Served from what the last read decrypted. Without a key there is nothing to connect with yet;
    // the skill tells the agent how the user provides one.
    yield* ctx.mcp.transform(editor => {
      const doop = run(Effect.map(Effect.all([Ref.get(settings), Ref.get(key)]), ([current, agent]) => Option.flatMap(current, value => server(value, agent))));

      if (Option.isSome(doop)) {
        editor.set("doop", doop.value);
      }
    });

    yield* Deferred.succeed(registered, undefined);
  }),
});
