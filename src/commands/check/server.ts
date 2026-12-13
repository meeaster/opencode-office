import { Effect, FileSystem, Result, Schedule, Schema } from "effect";
import { HttpClient } from "effect/http";
import { join } from "node:path";

import { cloneTarget } from "../../features/opencode/delivery.ts";
import { cloneFolder, entry as entryAt } from "../../features/opencode/ownership.ts";
import { executorEnvFile, OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { issueLines, openDecodeOptions } from "../../parse.ts";
import type { Stage } from "../../report/index.ts";
import { anyFailure, LoadedPlugin, messageOf, LoadedSkill } from "./context.ts";
import type { Context, Report, RootAnswer } from "./context.ts";

// OpenCode's list responses, with only the fields the check reads.
const Listing = <S extends Schema.Top>(item: S) => Schema.Struct({ data: Schema.Array(item) });

const Agents = Listing(Schema.Struct({ id: Schema.String }));
const Skills = Listing(LoadedSkill);
const Plugins = Listing(LoadedPlugin);
const McpServers = Listing(Schema.Struct({ name: Schema.String, status: Schema.Struct({ status: Schema.String, error: Schema.optionalKey(Schema.String) }) }));

/**
 * What the OpenCode server loads at the office root: agents, plugins and, with the executor package's
 * plugin, the office-executor MCP.
 * Succeeds with the root's skills and plugins once the server listed them.
 */
export const rootSession = Effect.fn("check.rootSession")(function* (office: Office, report: Report, run: Pick<Context, "loaded">, { auth, opencode, hasToken }: { auth: { authorization: string }; opencode: string; hasToken: boolean }, stage?: Pick<Stage, "detail">) {
  const fs = yield* FileSystem.FileSystem;
  if (office.opencode === undefined) {
    return undefined;
  }
  const base = office.opencode.directory;
  const headers = { ...auth, "x-opencode-directory": base };
  let root: RootAnswer | undefined;

  yield* stage?.detail("root: agents, skills, plugins and MCP") ?? Effect.void;

  yield* Effect.gen(function* () {
    const agents = yield* settle(getJson(`${opencode}/api/agent`, Agents, headers), (answer) => answer.data.length > 0);

    yield* report(agents.data.length > 0, "root: agents", agents.data.map((agent) => agent.id).join(", "));

    // Which skills load is the runtime's and its plugins' business; the root's list feeds the outside section.
    const skills = (yield* getJson(`${opencode}/api/skill`, Skills, headers)).data;

    // The root's plugins, which every folder of the office loads: each package's, the office package's
    // included. A folder still loading lists none of them yet.
    // Declared clones count once they are linked; a running server only loads a link it saw appear.
    const linkedClones: Office["plugins"] = [];

    for (const plugin of office.plugins) {
      const link = yield* entryAt(office, plugin.name);

      if (link?.office === true && !link.copied && link.target === cloneTarget(plugin.name) && (yield* fs.exists(join(office.dir, cloneFolder, plugin.name, ".git")).pipe(Effect.orElseSucceed(() => false)))) {
        linkedClones.push(plugin);
      }
    }

    const plugins = [...run.loaded.plugins, ...linkedClones.map((plugin) => plugin.name)];
    const folder = `${base}/.opencode/plugins/`;

    // Each plugin OpenCode loaded from the root's .opencode/plugins/, by folder name.
    const byName = (answer: typeof Plugins.Type) =>
      new Map(answer.data.flatMap(({ source, state }) => (source.type === "local" && source.path?.startsWith(folder) ? [[source.path.slice(folder.length), state] as const] : [])));

    const pluginAnswer = yield* settle(getJson(`${opencode}/api/plugin`, Plugins, headers), (answer) => plugins.every((name) => byName(answer).has(name)));
    const states = byName(pluginAnswer);

    // What loads from outside is the same in every folder, so the root's answer stands for all.
    root = { skills, plugins: pluginAnswer.data };

    const pluginProblems = plugins.flatMap((name) => {
      const state = states.get(name);

      return state === undefined ? [`${name} not loaded`] : state.status === "active" ? [] : [`${name} failed: ${state.error ?? "no error given"}`];
    });

    const movedLinks = linkedClones.map(clone => clone.name).filter(name => !states.has(name));
    const hint = movedLinks.length ? `; if sync just moved a link for ${movedLinks.join(", ")}, restart OpenCode to pick up its new target` : "";

    yield* report(pluginProblems.length === 0, "root: plugins", pluginProblems.length === 0 ? `${plugins.join(", ")} active` : pluginProblems.join("; ") + hint);

    // The executor package's plugin serves office-executor: an office without it has no server to wait for.
    if (!run.loaded.plugins.has("executor")) {
      return;
    }

    const mcp = yield* settle(
      getJson(`${opencode}/api/mcp`, McpServers, headers),
      (answer) => !hasToken || answer.data.some((entry) => entry.name === "office-executor" && entry.status.status === "connected"),
    );

    const executor = mcp.data.find((entry) => entry.name === "office-executor");
    const status = executor?.status.status ?? "missing";

    yield* report(
      status === "connected" || !hasToken,
      "root: office-executor MCP",
      hasToken ? `${status}${executor?.status.error === undefined ? "" : ` ${executor.status.error}`}` : `no token yet: office setup saves one in ${executorEnvFile(office)}`,
    );
  }).pipe(anyFailure, Effect.catch(error => report(false, "root: OpenCode", messageOf(error))));

  return root;
});

/** GETs `url` within 10 seconds and decodes its JSON with `schema`; any status but 2xx, or an answer `schema` can't read, fails as one line naming the URL. */
export function getJson<S extends Schema.Codec<unknown, unknown>>(url: string, schema: S, headers: Record<string, string> = {}) {
  return Effect.gen(function* () {
    const response = yield* HttpClient.get(url, { headers }).pipe(Effect.timeout("10 seconds"));

    if (response.status < 200 || response.status > 299) {
      return yield* new OfficeError({ message: `${url}: HTTP ${response.status}` });
    }

    const answer = Schema.decodeUnknownResult(Schema.fromJsonString(schema), openDecodeOptions)(yield* response.text);

    if (Result.isFailure(answer)) {
      return yield* new OfficeError({ message: `${url}: ${issueLines(answer.failure.issue, ["answer"]).join("; ")}` });
    }

    return answer.success;
  });
}

// Right after `office up`, OpenCode refuses connections, then lists no agents until the folder
// has loaded. Ask every 2 seconds until `ready` holds or 30 answers came, and succeed with the last
// answer, or fail with the last failure when the last try failed.
export function settle<A, E, R>(read: Effect.Effect<A, E, R>, ready: (value: A) => boolean) {
  return Effect.result(read).pipe(
    Effect.repeat({ schedule: Schedule.spaced("2 seconds"), times: 29, until: (result) => Result.isSuccess(result) && ready(result.success) }),
    Effect.flatMap((result) => Result.isSuccess(result) ? Effect.succeed(result.success) : Effect.fail(result.failure)),
  );
}
