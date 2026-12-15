// Gives every session the office's browser tools as MCP servers, each only where its command is
// installed, and registers the package's browser-automation skill. (OpenCode ships a skill named
// `browser` itself, for its in-app browser.)
//
// - agent-browser drives a headless Chromium of its own: the executable Office activated. It
//   launches AGENT_BROWSER_EXECUTABLE_PATH when that is set: Google Chrome from apt on a machine
//   that opted in (system_chrome), which the office's environment file sets and the server has
//   from its start.
// - Browse drives the user's own Chrome through its relay and extension. The package's install script puts the binary in ~/.local/bin, as Browse's installer does (or
//   $XDG_BIN_HOME, or $OPENCODE_BROWSER_HOME/bin), and those are the only places this looks:
//   xdg-utils ships an unrelated `browse` on the PATH.
//
// A missing command registers nothing, and nothing here fails a session. The office bundles it
// with the applied settings and tools readers into the one index.js an office holds, leaving
// `effect` and `@opencode/plugin` to OpenCode, so it runs with nothing installed.
import { accessSync, constants, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Config, Deferred, Effect, Option, Ref, Result, Schedule, Schema, Stream } from "effect";
import { UserDirectories } from "effect/persistence";
import { Plugin, Skill } from "@opencode/plugin/effect";
import type { Mcp } from "@opencode/plugin/effect";
import type { SkillDomain } from "@opencode/plugin/effect/skill";
import type { MCPDomain } from "@opencode/plugin/effect/mcp";
import { officeRootOf, packageFolderOf, watchAppliedSettingsAs, watchPackageFolder } from "@office/core/sdk/applied-settings";
import { currentLink, readLocation, resolveTool, toolsLocationPath } from "@office/core/tools/applied";
import { agentBrowser } from "../tool.ts";

class SkillFileError extends Schema.TaggedError<SkillFileError>()("SkillFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const Settings = Schema.Struct({ agent_browser_tools: Schema.String, browse: Schema.Boolean, system_chrome: Schema.Boolean });

type Settings = typeof Settings.Type;

const defaults: Settings = { agent_browser_tools: "core", browse: true, system_chrome: false };

const Header = Schema.Struct({ description: Schema.String.check(Schema.makeFilter(text => text.trim() !== "")) });

const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Whether `path` is a file this process may execute. */
const executable = (path: string) => Effect.try(() => accessSync(path, constants.X_OK)).pipe(Effect.as(true), Effect.orElseSucceed(() => false));

/** A variable of the server's environment, absent when unset or empty. */
const variable = (name: string) => Config.option(Config.String(name)).pipe(Effect.map(Option.filter(value => value !== "")), Effect.orElseSucceed(() => Option.none<string>()));

/** Browse's binary, where its installer puts it. */
const findBrowse = Effect.gen(function* () {
  const browserHome = yield* variable("OPENCODE_BROWSER_HOME");
  const binHome = yield* variable("XDG_BIN_HOME");
  const home = yield* Effect.option(UserDirectories.make().home);
  const dirs = [...Option.toArray(Option.map(browserHome, dir => join(dir, "bin"))), ...Option.toArray(binHome), ...Option.toArray(Option.map(home, dir => join(dir, ".local/bin")))];

  for (const path of dirs.map(dir => join(dir, "browse"))) {
    if (yield* executable(path)) {
      return Option.some(path);
    }
  }

  return Option.none<string>();
});

/** Each server this session gets, by name, with its command; why each other one is absent; and notes on what they drive. */
type Servers = { present: Map<string, Array<string>>; absent: Array<string>; notes: Array<string> };

/** Which browser agent-browser launches from this server, and whether the server predates the office's choice. */
const launchNotes = Effect.fn("browser.launchNotes")(function* (settings: Settings) {
  const path = yield* variable("AGENT_BROWSER_EXECUTABLE_PATH");

  if (Option.isSome(path)) {
    return [`\`agent-browser\` launches \`${path.value}\` (AGENT_BROWSER_EXECUTABLE_PATH)${(yield* executable(path.value)) ? "" : ", which isn't an executable file on this machine, so launches fail"}, with a temporary profile of its own`];
  }

  if (settings.system_chrome) {
    return ["`agent-browser` launches its own Chrome for Testing: the package's `system_chrome` is on, but this OpenCode server's environment has no AGENT_BROWSER_EXECUTABLE_PATH. The office's environment file sets it where the setup applies (`office check` says), and the server gets it on restart; run `office up --upgrade` from an outside terminal to apply a changed definition"];
  }

  return [];
});

/** Why agent-browser is registered or not, from the tool the office activated. */
const agentBrowserServer = Effect.fn("browser.agentBrowserServer")(function* (office: string, tools: string) {
  const resolved = yield* Effect.result(resolveTool(office, agentBrowser));

  if (Result.isFailure(resolved)) {
    return Result.fail(`\`agent-browser\`: ${resolved.failure.message}`);
  }

  switch (resolved.success.status) {
    case "ready": return Result.succeed([resolved.success.path, "mcp", "--tools", tools]);
    case "missing": return Result.fail("`agent-browser`: no applied executable; `office up` activates it");
    case "upgrade-pending": return Result.fail(`\`agent-browser\`: applied version ${resolved.success.version} is below ${agentBrowser.minimum}; run \`office up --upgrade\``);
    case "drifted": return Result.fail(`\`agent-browser\`: ${resolved.success.message}`);
  }
});

const servers = Effect.fn("browser.servers")(function* (office: string, settings: Settings) {
  const present = new Map<string, Array<string>>();
  const absent: Array<string> = [];
  const tools = settings.agent_browser_tools.replaceAll(/\s+/g, "");

  if (tools === "") {
    absent.push("`agent-browser`: turned off (the package's `agent_browser_tools` setting is empty)");
  } else {
    const server = yield* agentBrowserServer(office, tools);

    if (Result.isSuccess(server)) {
      present.set("agent-browser", server.success);
    } else {
      absent.push(server.failure);
    }
  }

  if (!settings.browse) {
    absent.push("`browse`: turned off (the package's `browse` setting is false)");
  } else {
    const browse = yield* findBrowse;

    if (Option.isNone(browse)) {
      absent.push("`browse`: not installed yet. `office up` installs it once (or `mise install`, or `mise run browser:install`); it updates itself after that, and the user pairs Chrome once with `~/.local/bin/browse pair`");
    } else {
      present.set("browse", [browse.value, "mcp"]);
    }
  }

  return { present, absent, notes: present.has("agent-browser") ? yield* launchNotes(settings) : [] } satisfies Servers;
});

/** The skill as OpenCode registers it, with which servers this session has. */
const readSkill = Effect.fn("browser.readSkill")(function* (office: string, path: string, settings: Settings) {
  const text = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new SkillFileError({ path, message: errorMessage(error) }) });
  const header = frontMatter.exec(text);

  if (header === null) {
    return yield* new SkillFileError({ path, message: `${path} has no front matter` });
  }
  const meta = yield* Effect.try({ try: () => Bun.YAML.parse(header[1]), catch: error => new SkillFileError({ path, message: `${path}: ${errorMessage(error)}` }) }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Header)),
    Effect.mapError(() => new SkillFileError({ path, message: `${path} has no description` })),
  );
  const { present, absent, notes } = yield* servers(office, settings);
  const available = [...[...present].map(([name, command]) => `- \`${name}\`: registered, running \`${command.join(" ")}\``), ...absent.map(reason => `- ${reason}`), ...notes.map(note => `- ${note}`)];

  return yield* Schema.decodeUnknownEffect(Skill.Info)({
    id: "browser-automation",
    name: "browser-automation",
    description: meta.description,
    path,
    content: `${text.slice(header[0].length)}\n## This session's servers\n\n${available.join("\n")}\n`,
  }).pipe(Effect.mapError(error => new SkillFileError({ path, message: error.message })));
});

/** What a tools file or link is now, by inode and modification time; empty when it isn't there or can't be read. */
const fileIdentity = (path: string) => Effect.try(() => lstatSync(path, { throwIfNoEntry: false })).pipe(
  Effect.map(entry => entry === undefined ? "" : `${entry.ino}:${entry.mtimeMs}`),
  Effect.orElseSucceed(() => ""),
);

/** The office's applied tools as activation leaves them: where sync says they are, and the link naming the active generation. */
const toolsState = Effect.fn("browser.toolsState")(function* (office: string) {
  const location = yield* Effect.result(readLocation(office));
  const current = Result.isSuccess(location) && Option.isSome(location.success) ? yield* fileIdentity(currentLink(location.success.value.tools)) : "";

  return { identity: `${yield* fileIdentity(join(office, toolsLocationPath))}|${current}`, problem: Result.isFailure(location) ? Option.some(location.failure.message) : Option.none<string>() };
});

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly skill: Pick<SkillDomain, "transform" | "reload">;
  readonly mcp: Pick<MCPDomain, "transform" | "reload">;
}

export default Plugin.define({
  id: "browser",
  effect: (ctx: Host) => Effect.gen(function* () {
    const folder = yield* Effect.orDie(packageFolderOf(import.meta.dirname, "browser"));
    const office = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    const path = join(folder, "skills/browser-automation/SKILL.md");
    // The package's defaults until a sync applies its settings; a failed read keeps the last ones.
    const settings = yield* Ref.make(defaults);
    const lastSkill = yield* Ref.make(Option.none<Skill.Info>());
    const read = yield* Deferred.make<void>();
    const registered = yield* Deferred.make<void>();
    // OpenCode calls a transform synchronously; its reads run there, logging through OpenCode's logger.
    const run = Effect.runSyncWith(yield* Effect.context<never>());
    const reload = Effect.when(Effect.all([ctx.skill.reload(), ctx.mcp.reload()], { concurrency: "unbounded", discard: true }), Deferred.isDone(registered));

    yield* watchAppliedSettingsAs(office, "browser", Settings).pipe(
      Stream.runForEach(result => Result.match(result, {
        onFailure: error => Effect.logError(`browser plugin: cannot read the applied settings: ${error.message}`),
        onSuccess: next => Ref.set(settings, next).pipe(Effect.andThen(reload)),
      }).pipe(Effect.andThen(Deferred.succeed(read, undefined)))),
      Effect.catch(error => Effect.logError(`browser plugin: stopped following the applied settings: ${error.message}`)),
      Effect.ensuring(Deferred.succeed(read, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    );
    // A new package set can bring new skill text.
    yield* watchPackageFolder(office, "browser").pipe(
      Stream.runForEach(() => reload),
      Effect.catch(error => Effect.logError(`browser plugin: stopped following the package's replacement: ${error.message}`)),
      Effect.forkScoped({ startImmediately: true }),
    );

    // Activation switches the tools' current link, or sync moves the tools folder: a poll sees
    // either. The baseline is taken now, since activation can replace a missing link before the first poll.
    const tools = yield* Ref.make((yield* toolsState(office)).identity);

    yield* Effect.gen(function* () {
      const next = yield* toolsState(office);

      if (next.identity === (yield* Ref.getAndSet(tools, next.identity))) {
        return;
      }

      if (Option.isSome(next.problem)) {
        yield* Effect.logError(`browser plugin: applied tools aren't watched: ${next.problem.value}`);
      }
      yield* reload;
    }).pipe(Effect.repeat(Schedule.spaced("1500 millis")), Effect.forkScoped);
    yield* Deferred.await(read);

    yield* ctx.skill.transform(editor => {
      const skill = run(Ref.get(settings).pipe(
        Effect.flatMap(current => readSkill(office, path, current)),
        Effect.flatMap(skill => Ref.set(lastSkill, Option.some(skill))),
        Effect.catch(error => Effect.logError(`browser plugin: cannot read browser-automation: ${error.message}`)),
        Effect.andThen(Ref.get(lastSkill)),
      ));

      if (Option.isSome(skill)) {
        editor.add(skill.value);
      }
    });

    // Finding the servers can't fail: what keeps one away is a reason the skill gives.
    yield* ctx.mcp.transform(editor => {
      const { present } = run(Effect.flatMap(Ref.get(settings), current => servers(office, current)));

      for (const [name, command] of present) {
        editor.set(name, { type: "local", command } satisfies Mcp.ServerConfig);
      }
    });

    yield* Deferred.succeed(registered, undefined);
  }),
});
