// Registers the package's github skill, with its act section only while `act` is on, and while `opencode_mcp` is on connects every session to
// GitHub's remote MCP server as the `github` MCP server. Sessions reach GitHub through the package's
// github Executor app while `executor_app` is on; the skill names the routes that are on.
//
// The `github` MCP server authenticates with a token the owner stores encrypted in the office with
// `office secrets set github GITHUB_TOKEN`; the plugin decrypts it with `readSecret` when it loads
// and each time the encrypted file changes, and serves the value it holds. The token never reaches
// a log or an error message.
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

class GitHubFileError extends Schema.TaggedError<GitHubFileError>()("GitHubFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const Settings = Schema.Struct({ opencode_mcp: Schema.Boolean, executor_app: Schema.Boolean, readonly: Schema.Boolean, act: Schema.Boolean });

type Settings = typeof Settings.Type;

const token = { package: "github", name: "GITHUB_TOKEN" } as const;

/** GitHub's remote MCP server, with its default toolsets. */
const serverUrl = "https://api.githubcopilot.com/mcp/";

const Header = Schema.Struct({ description: Schema.String.check(Schema.makeFilter(text => text.trim() !== "")) });

const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

const direct = "Sessions reach it as the `github` MCP server, with the token the office keeps encrypted, as described under \"With the token\".";

const readOnly = " The office asked GitHub's server for its read tools only, so there are no tools that change anything.";

const executorRoute = "Sessions reach it through Executor: the `github` app's tools, found with office-executor's search, as described under \"Through Executor\". There is no `github` MCP server.";

const both =
  "Sessions reach it two ways: as the `github` MCP server, with the token the office keeps encrypted, and through Executor, as the `github` app's tools; both are described above. Use the `github` MCP server's tools when this session has them: they are called directly, without Executor's search and approvals. Use the Executor app when the server has no tools, when they don't cover the task, or when the user asks for it.";

const neither =
  "This office connects no sessions to it: there is no `github` MCP server and no `github` Executor app, so this session has no tools for GitHub's API. To give sessions those tools, the office turns on `opencode_mcp` (the `github` MCP server, with a token) or `executor_app` (the `github` Executor app, with the executor package) in the github package's settings in office.ts, and runs office sync.";

interface Route {
  readonly connection: string;
  readonly omit: ReadonlyArray<string>;
}

/** How this office's sessions reach GitHub, and the skill's sections for routes that are off, which it leaves out. */
function route(settings: Settings): Route {
  if (settings.opencode_mcp && settings.executor_app) {
    return { connection: both, omit: [] };
  }
  if (settings.opencode_mcp) {
    return { connection: direct, omit: ["Through Executor"] };
  }
  if (settings.executor_app) {
    return { connection: executorRoute, omit: ["With the token"] };
  }

  return { connection: neither, omit: ["With the token", "Through Executor"] };
}

/** The skill's sections this office leaves out: routes that are off, and act unless it is installed. */
function omitted(settings: Settings): ReadonlyArray<string> {
  return settings.act ? route(settings).omit : [...route(settings).omit, "Running workflows locally (act)"];
}

/** What the skill says of the token while the server has none to connect with. */
function tokenNote(state: SecretState): string {
  if (state.state === "missing") {
    return " The token isn't provided yet, so there is no `github` MCP server: the user stores one with `office secrets set github GITHUB_TOKEN` in their own terminal, as described under \"With the token\".";
  }

  if (state.state === "locked") {
    return ` The office keeps the token, but it can't be decrypted here (${state.reason}), so there is no \`github\` MCP server. Don't ask for the token: the user gives this machine an age identity the office's encrypted secrets are encrypted to (see "Portable secrets" in the office README), and the tools arrive once it decrypts.`;
  }

  return "";
}

function connection(settings: Settings, state: SecretState): string {
  if (!settings.opencode_mcp) {
    return route(settings).connection;
  }

  return `${route(settings).connection}${settings.readonly ? readOnly : ""}${tokenNote(state)}`;
}

/** `body` without its `## ` sections titled in `omit`. */
function withoutSections(body: string, omit: ReadonlyArray<string>): string {
  return body.split(/(?=^## )/m).filter(part => !omit.some(title => part.startsWith(`## ${title}\n`) || part.startsWith(`## ${title}\r\n`))).join("");
}

/** The skill as OpenCode registers it, with the routes this office's sessions have. */
const readSkill = Effect.fn("github.readSkill")(function* (path: string, settings: Settings, state: SecretState) {
  const text = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new GitHubFileError({ path, message: errorMessage(error) }) });
  const header = frontMatter.exec(text);

  if (header === null) {
    return yield* new GitHubFileError({ path, message: `${path} has no front matter` });
  }
  const meta = yield* Effect.try({ try: () => Bun.YAML.parse(header[1]), catch: error => new GitHubFileError({ path, message: `${path}: ${errorMessage(error)}` }) }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Header)),
    Effect.mapError(() => new GitHubFileError({ path, message: `${path} has no description` })),
  );

  return yield* Schema.decodeUnknownEffect(Skill.Info)({
    id: "github",
    name: "github",
    description: meta.description,
    path,
    content: `${withoutSections(text.slice(header[0].length), omitted(settings)).trimEnd()}\n\n## This office's GitHub\n\n${connection(settings, state)}\n`,
  }).pipe(Effect.mapError(error => new GitHubFileError({ path, message: error.message })));
});

/** The github server with the office's token, or none: with `opencode_mcp` off, or without a token to connect with. */
function server(settings: Settings, state: SecretState): Option.Option<Mcp.ServerConfig> {
  if (!settings.opencode_mcp || state.state !== "ready") {
    return Option.none();
  }
  const authorization = { Authorization: `Bearer ${Redacted.value(state.value).trim()}` };

  return Option.some({ type: "remote", url: serverUrl, oauth: false, headers: settings.readonly ? { ...authorization, "X-MCP-Readonly": "true" } : authorization });
}

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly skill: Pick<SkillDomain, "transform" | "reload">;
  readonly mcp: Pick<MCPDomain, "transform" | "reload">;
}

export default Plugin.define({
  id: "github",
  effect: (ctx: Host) => Effect.gen(function* () {
    const folder = yield* Effect.orDie(packageFolderOf(import.meta.dirname, "github"));
    const office = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    const skillFile = join(folder, "skills/github/SKILL.md");
    // Until a sync applies settings, the skill and server wait for them.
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
      const next: SecretState = Option.isSome(current) && current.value.opencode_mcp ? yield* readSecret(office, token) : { state: "missing" };
      const previous = yield* Ref.getAndSet(key, next);

      if (next.state === "locked" && (previous.state !== "locked" || previous.reason !== next.reason)) {
        yield* Effect.logError(`github plugin: the GitHub token can't be read: ${next.reason}`);
      }

      if (next.state !== previous.state || next.state === "ready") {
        yield* reload;
      }
    }));

    // Only a change to this package's settings reloads, not another package's.
    yield* watchAppliedSettingsAs(office, "github", Settings).pipe(
      Stream.runForEach(result => Result.match(result, {
        onFailure: error => Effect.logError(`github plugin: cannot read the applied settings: ${error.message}`),
        onSuccess: next => Ref.set(settings, Option.some(next)).pipe(Effect.andThen(refreshKey), Effect.andThen(reload)),
      }).pipe(Effect.andThen(Deferred.succeed(read, undefined)))),
      Effect.catch(error => Effect.logError(`github plugin: stopped following the applied settings: ${error.message}`)),
      Effect.ensuring(Deferred.succeed(read, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Deferred.await(read);

    // OpenCode doesn't load its MCP servers again by itself when the token is stored, replaced or
    // removed, so sessions would wait for a restart.
    yield* watchSecret(office, "github").pipe(
      Stream.runForEach(() => refreshKey.pipe(Effect.andThen(Deferred.succeed(keyRead, undefined)))),
      Effect.catch(error => Effect.logError(`github plugin: stopped following the encrypted token: ${error.message}`)),
      Effect.ensuring(Deferred.succeed(keyRead, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    );
    // A new package set can bring new skill text.
    yield* watchPackageFolder(office, "github").pipe(
      Stream.runForEach(() => reload),
      Effect.catch(error => Effect.logError(`github plugin: stopped following the package's replacement: ${error.message}`)),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Deferred.await(keyRead);

    yield* ctx.skill.transform(editor => {
      const skill = run(Effect.flatMap(Effect.all([Ref.get(settings), Ref.get(key)]), ([current, state]) => Option.isNone(current)
        ? Effect.succeed(Option.none<Skill.Info>())
        : readSkill(skillFile, current.value, state).pipe(
          Effect.flatMap(skill => Ref.set(lastSkill, Option.some(skill))),
          Effect.catch(error => Effect.logError(`github plugin: cannot read github: ${error.message}`)),
          Effect.andThen(Ref.get(lastSkill)),
        )));

      if (Option.isSome(skill)) {
        editor.add(skill.value);
      }
    });

    // Served from what the last read decrypted. Without a token there is nothing to connect with yet;
    // the skill tells the agent how the user provides one.
    yield* ctx.mcp.transform(editor => {
      const github = run(Effect.map(Effect.all([Ref.get(settings), Ref.get(key)]), ([current, state]) => Option.flatMap(current, value => server(value, state))));

      if (Option.isSome(github)) {
        editor.set("github", github.value);
      }
    });

    yield* Deferred.succeed(registered, undefined);
  }),
});
