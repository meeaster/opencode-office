import { Effect, Result, Schedule, Schema, SchemaIssue } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { PackageError } from "@office/core/sdk";
import type { OfficeInfo } from "@office/core/sdk";
import { openDecodeOptions } from "./decode.ts";

export type Report = (ok: boolean | "warn", name: string, detail: string) => Effect.Effect<void>;

/** A plugin as OpenCode's server lists it, with only the fields the check reads; one that failed to load can have no `id`. */
export const LoadedPlugin = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  source: Schema.Struct({ type: Schema.String, path: Schema.optionalKey(Schema.String) }),
  state: Schema.Struct({ status: Schema.String, error: Schema.optionalKey(Schema.String) }),
});

export type LoadedPlugin = Schema.Schema.Type<typeof LoadedPlugin>;

/** A skill as OpenCode's server lists it. */
export const LoadedSkill = Schema.Struct({ id: Schema.String, path: Schema.String });

export type LoadedSkill = Schema.Schema.Type<typeof LoadedSkill>;

/** The root session's skills and plugins as the server listed them. */
export type RootAnswer = { skills: ReadonlyArray<LoadedSkill>; plugins: ReadonlyArray<LoadedPlugin> };

// OpenCode's list responses, with only the fields the check reads.
const Listing = <S extends Schema.Top>(item: S) => Schema.Struct({ data: Schema.Array(item) });

const Agents = Listing(Schema.Struct({ id: Schema.String }));
const Skills = Listing(LoadedSkill);
const Plugins = Listing(LoadedPlugin);
const McpServers = Listing(Schema.Struct({ name: Schema.String, status: Schema.Struct({ status: Schema.String, error: Schema.optionalKey(Schema.String) }) }));

/** Checks the root session and returns its skills and plugins when available. */
export const rootSession = Effect.fn("check.rootSession")(function* (office: Pick<OfficeInfo, "opencode">, report: Report, plugins: ReadonlySet<string>, { auth, opencode }: { auth: { authorization: string }; opencode: string }) {
  if (office.opencode === undefined) {
    return undefined;
  }
  const base = office.opencode.directory;
  const headers = { ...auth, "x-opencode-directory": base };
  let root: RootAnswer | undefined;

  yield* Effect.gen(function* () {
    const agents = yield* settle(getJson(`${opencode}/api/agent`, Agents, headers), (answer) => answer.data.length > 0);

    yield* report(agents.data.length > 0, "root: agents", agents.data.map((agent) => agent.id).join(", "));

    // Which skills load is the runtime's and its plugins' business; the root's list feeds the outside section.
    const skills = (yield* getJson(`${opencode}/api/skill`, Skills, headers)).data;

    // The root's plugins, which every folder of the office loads: each package's, the office package's
    // included. A folder still loading lists none of them yet.
    const names = [...plugins];
    const folder = `${base}/.opencode/plugins/`;

    // Each plugin OpenCode loaded from the root's .opencode/plugins/, by folder name.
    const byName = (answer: typeof Plugins.Type) =>
      new Map(answer.data.flatMap(({ source, state }) => (source.type === "local" && source.path?.startsWith(folder) ? [[source.path.slice(folder.length), state] as const] : [])));

    const pluginAnswer = yield* settle(getJson(`${opencode}/api/plugin`, Plugins, headers), (answer) => names.every((name) => byName(answer).has(name)));
    const states = byName(pluginAnswer);

    // What loads from outside is the same in every folder, so the root's answer stands for all.
    root = { skills, plugins: pluginAnswer.data };

    const pluginProblems = names.flatMap((name) => {
      const state = states.get(name);

      return state === undefined ? [`${name} not loaded`] : state.status === "active" ? [] : [`${name} failed: ${state.error ?? "no error given"}`];
    });

    yield* report(pluginProblems.length === 0, "root: plugins", pluginProblems.length === 0 ? `${names.join(", ")} active` : pluginProblems.join("; "));

    const mcp = yield* settle(
      getJson(`${opencode}/api/mcp`, McpServers, headers),
      answer => answer.data.every(entry => entry.status.status !== "pending"),
    );
    for (const { name, status } of mcp.data) {
      yield* report(status.status === "disabled" || status.status === "connected" ? true : "warn", `root: ${name} MCP`, status.error ? `${status.status} ${status.error}` : status.status);
    }
  }).pipe(Effect.catch(error => report(false, "root: OpenCode", error.message)));

  return root;
});

/** GETs `url` within 10 seconds and decodes its JSON with `schema`; any status but 2xx, or an answer `schema` can't read, fails as one line naming the URL. */
export function getJson<S extends Schema.Codec<unknown, unknown>>(url: string, schema: S, headers: Record<string, string> = {}) {
  return Effect.gen(function* () {
    const response = yield* HttpClient.get(url, { headers }).pipe(Effect.timeout("10 seconds"), Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }));

    if (response.status < 200 || response.status > 299) {
      return yield* new PackageError({ message: `${url}: HTTP ${response.status}` });
    }

    const answer = Schema.decodeUnknownResult(Schema.fromJsonString(schema), openDecodeOptions)(yield* response.text);

    if (Result.isFailure(answer)) {
      const issues = SchemaIssue.makeFormatterStandardSchemaV1()(answer.failure.issue).issues.map(issue => {
        const path = (issue.path ?? []).map(part => typeof part === "object" ? part.key : part)
          .map(key => typeof key === "number" ? `[${key}]` : `.${String(key)}`).join("");
        return `answer${path}: ${issue.message}`;
      });
      return yield* new PackageError({ message: `${url}: ${issues.join("; ")}` });
    }

    return answer.success;
  });
}

// A live server may still be loading the folder. Report a failed request immediately.
function settle<A, E, R>(read: Effect.Effect<A, E, R>, ready: (value: A) => boolean) {
  return read.pipe(Effect.repeat({ schedule: Schedule.spaced("2 seconds"), times: 29, until: ready }));
}
