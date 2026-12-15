import { workspaceSource } from "../../../test/support/package-source.ts";
// Fixtures for `office opencode context`: a recording `opencode` executable that answers `opencode
// service status` and `opencode api` from a scenario, the same scenario as a Desktop transport, and
// OpenCode answers with distinct sentinels in every body a report must not show unasked.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { ConfigProvider, Effect, Schedule, Schema } from "effect";
import type { Entries } from "@office/core/sdk";
import { readEntries } from "../../../src/gather.ts";
import { failureOf, run } from "../../../test/support/effect.ts";
import { parse } from "../context/api.ts";
import type { Get } from "../context/api.ts";
import definition from "../office.ts";
import { opencode } from "../handles.ts";

/** Every sentinel starts with this: none may reach a report, error or index unasked. */
export const sentinel = "SENTINEL";

/** An answer as the fixture serves it; it reaches the engine as JSON text, as on the wire. */
export type Answer = { status: number; body: unknown };

export type Scenario = {
  server?: string;
  routes: Record<string, Answer>;
  /** Context usage before and after the probe's prompt; `after: null` fails that read. */
  before?: unknown;
  after?: unknown;
  /** Whether a deleted session still answers, as when removal didn't take. */
  sticky?: boolean;
  /** Whether the usage read after the prompt never answers. */
  hang?: boolean;
};

const script = (dir: string) => `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
appendFileSync(dir + "/calls.jsonl", JSON.stringify(args) + "\\n");
const scenario = JSON.parse(readFileSync(dir + "/scenario.json", "utf8"));
const answer = (status, body) => {
  if (body !== undefined) process.stdout.write(JSON.stringify(body));
  if (status !== 200) { process.stderr.write("HTTP " + status + " Error\\n"); process.exit(1); }
  process.exit(0);
};
if (args[0] === "service") { process.stdout.write((scenario.server ?? "http://127.0.0.1:4999") + "\\n"); process.exit(0); }
const [, method, path] = args;
const bare = path.split("?")[0];
if (method === "POST" && bare === "/api/session") for (const flag of ["prompted", "deleted"]) rmSync(dir + "/" + flag, { force: true });
if (method === "POST" && /\\/prompt$/.test(bare)) writeFileSync(dir + "/prompted", "");
if (/\\/context\\/usage$/.test(bare) && scenario.before !== undefined) {
  const prompted = existsSync(dir + "/prompted");
  if (prompted && scenario.hang) {
    writeFileSync(dir + "/reading", "");
    setInterval(() => {}, 1000);
  }
  else if (prompted && scenario.after === null) answer(500, { _tag: "UnknownError", message: "failed near ${sentinel}-ERROR" });
  else answer(200, prompted ? scenario.after : scenario.before);
}
else {
  if (method === "DELETE") writeFileSync(dir + "/deleted", "");
  if (method === "GET" && /^\\/api\\/session\\/ses_[A-Za-z0-9]+$/.test(bare) && existsSync(dir + "/deleted") && !scenario.sticky) {
    answer(404, { _tag: "SessionNotFoundError", message: "gone" });
  }
  const route = scenario.routes[method + " " + path] ?? scenario.routes[method + " " + bare];
  if (route === undefined) answer(404, undefined);
  answer(route.status, route.body);
}
`;

/** Installs the fake at `<home>/.opencode/bin/opencode`, recording into that folder. */
export function installFake(home: string, scenario: Scenario) {
  const bin = join(home, ".opencode/bin");

  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "scenario.json"), JSON.stringify(scenario));
  writeFileSync(join(bin, "opencode"), script(bin));
  chmodSync(join(bin, "opencode"), 0o755);

  return {
    /** Every call's arguments, in order. */
    calls: (): Array<ReadonlyArray<string>> => (existsSync(join(bin, "calls.jsonl")) ? readFileSync(join(bin, "calls.jsonl"), "utf8").trim().split("\n").flatMap(line => (line === "" ? [] : [decodeCall(line)])) : []),
  };
}

const decodeCall = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** The scenario's GET routes as Desktop's read-only transport, recording each path. */
export function scenarioGet(scenario: Scenario, paths: Array<string>): Get {
  return path => Effect.sync(() => {
    paths.push(path);
    const bare = path.split("?")[0];

    const answer = /\/context\/usage$/.test(bare) && scenario.before !== undefined ? { status: 200, body: scenario.after } : scenario.routes[`GET ${path}`] ?? scenario.routes[`GET ${bare}`] ?? { status: 404, body: null };

    return { status: answer.status, body: parse(JSON.stringify(answer.body) ?? "") };
  });
}

/** The `opencode api` requests among `calls`, with their decoded bodies. */
export const requests = (calls: ReadonlyArray<ReadonlyArray<string>>) => calls.flatMap(args => (args[0] === "api" ? [{ method: args[1], path: args[2], body: args[4] === undefined ? undefined : decodeBody(args[4]) }] : []));

const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

const Item = Schema.Struct({
  id: Schema.String,
  section: Schema.String,
  order: Schema.Number,
  kind: Schema.String,
  name: Schema.String,
  owner: Schema.String,
  confidence: Schema.String,
  origin: Schema.String,
  related: Schema.Array(Schema.String),
  text: Schema.String,
  estimatedTokens: Schema.optionalKey(Schema.Number),
});

const Turn = Schema.Struct({ state: Schema.String, reason: Schema.optionalKey(Schema.String), contributions: Schema.Array(Item) });

/** The fields of the JSON report and the Desktop index the tests read. */
const ReportJson = Schema.Struct({
  estimate: Schema.Struct({ total: Schema.Number, lifecycle: Schema.Array(Schema.Struct({ name: Schema.String, tokens: Schema.Number })), history: Schema.optionalKey(Schema.Array(Schema.Struct({ category: Schema.String, tokens: Schema.Number }))) }),
  measurements: Schema.optionalKey(Schema.Json),
  inventory: Schema.Struct({ codeMode: Schema.Struct({ tools: Schema.Number, shown: Schema.Number }) }),
  package: Schema.optionalKey(Schema.Struct({ id: Schema.String, observed: Schema.Boolean })),
  contributions: Schema.Struct({ system: Schema.Array(Item), firstTurn: Turn, tools: Schema.Array(Item) }),
  shown: Schema.optionalKey(Schema.Struct({ section: Schema.String, items: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.NullOr(Schema.String) })) })),
});

export const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(ReportJson));

export const decodeIndex = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ sessionID: Schema.String, system: Schema.Array(Item), firstTurn: Turn, tools: Schema.Array(Item) })));

export const decodeDetail = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ availability: Schema.String, contribution: Item, text: Schema.NullOr(Schema.String) })));

export const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

export function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Config entries of the office's packages, as `office.ts` would register them. */
export function registries(config: ReadonlyArray<[owner: string, key: string]>): Entries {
  return registry => readEntries(config.map(([owner, key]) => ({ id: opencode.config.id, value: { key, value: { type: "remote", url: "https://example.invalid" } }, owner, namespace: owner, settings: {}, source: workspaceSource(""), folder: "", root: "" })), registry);
}

/** A fixture office: four installed packages, with the executor and office plugins delivered. */
export function makeOffice(office: string) {
  for (const name of ["executor", "office", "browser", "knowledge"]) {
    mkdirSync(join(office, ".office/packages", name), { recursive: true });
  }
  write(join(office, ".opencode/plugins/executor/index.js"), `export const server = "office-executor"; // ${sentinel}-BUNDLE`);
  write(join(office, ".opencode/plugins/office/index.js"), `const key = "office config"; const other = "browse";`);
}

const part = (source: string, label: string, text: string, factor: number) => ({ source, label, chars: text.length, tokens: Math.ceil(text.length / factor), text });

const codemode = [
  "# Code Mode",
  `Call tools inside execute. ${sentinel}-FRAMING`,
  "## Code Mode tools (call only inside `execute`)",
  "",
  "- office-executor (6 tools, none shown)",
  "- browse (3 tools, 1 shown) // the user's browser",
  "  - tools.browse.open({",
  "  url: string,",
  `}): Promise<void> // Open a page. ${sentinel}-SCHEMA`,
  "- automation (2 tools, none shown)",
].join("\n");

const mcpGuidance = `<mcp_instructions>\n  <server name="office-executor">\n    Use Executor. ${sentinel}-EXECUTOR ${"x".repeat(300)}\n  </server>\n  <server name="browse">\n    Drive the browser. ${sentinel}-BROWSE\n  </server>\n</mcp_instructions>`;

const skill = (id: string) => `  <skill>\n    <id>${id}</id>\n    <name>${id}</name>\n    <description>About ${id}. ${sentinel}-ADVERT-${id}</description>\n  </skill>\n`;

const skillGuidance = `Skills provide workflows.\n<available_skills>\n${skill("executor")}${skill("lonely")}${skill("report")}</available_skills>`;

/** OpenCode's sections, before and after the prompt's hooks added plugin entries; `factor` varies sizes. */
export function sections(office: string, factor: number, hooked: boolean) {
  const system = [
    part("core/system", "Base harness prompt", `You are a harness. ${sentinel}-HARNESS `.repeat(4), factor),
    part("core/codemode", "codemode", codemode, factor),
    part("core/mcp-guidance", "mcp-guidance", mcpGuidance, factor),
    part("core/skill-guidance", "skill-guidance", skillGuidance, factor),
    part("core/instructions", join(office, "AGENTS.md"), `Office rules. ${sentinel}-AGENTS`, factor),
    part("core/environment", "environment", "Working directory and platform.", factor),
    ...(hooked ? [
      part("api/executor", "executor", `Executor apps. ${sentinel}-ENTRY `.repeat(3), factor),
      part("api/office config", "office config", `Config guidance. ${sentinel}-CONFIG `.repeat(5), factor),
      part("api/stray", "stray", `Unclaimed. ${sentinel}-STRAY`, factor),
    ] : []),
  ];
  const tools = [
    part("tool/read", "read", `Read a file. ${sentinel}-TOOL-read `.repeat(20), factor),
    part("tool/mystery", "mystery", `Mystery tool. ${sentinel}-TOOL-mystery `.repeat(10), factor),
  ];

  return { system, tools };
}

export function usage(office: string, factor: number, hooked: boolean) {
  const { system, tools } = sections(office, factor, hooked);

  return {
    data: {
      sessionID: "ses_probe1",
      throughSeq: 0,
      compacted: false,
      compactionCount: 0,
      estimatedTotal: [...system, ...tools].reduce((sum, item) => sum + item.tokens, 0) + 3,
      window: { measured: 0, limit: 160_000, compactionTrigger: 136_000, lastOutput: 0, lastReasoning: 0 },
      cache: { last: { input: 0, cacheRead: 0, cacheWrite: 0 }, session: { input: 0, cacheRead: 0, cacheWrite: 0 }, misses: 0 },
      media: { count: 0, bytes: 0 },
      prompt: { source: "live", system, tools },
      buckets: [],
      steps: [],
    },
  };
}

export const runtimeSkill = (office: string, name: string) => join(office, ".office/runtime/plugins/executor/abc/package/skills", name, "SKILL.md");

export const evidenceRoutes = (office: string) => ({
  "GET /api/info": { status: 200, body: { version: "2.5.1", pid: 1 } },
  "GET /api/plugin": { status: 200, body: { data: [
    { id: "opencode.tool.read", source: { type: "builtin" }, state: { status: "active" } },
    { id: "opencode.tool.automation", source: { type: "builtin" }, state: { status: "active" } },
    { id: "executor", source: { type: "local", path: join(office, ".opencode/plugins/executor") }, state: { status: "active" } },
    { id: "office", source: { type: "local", path: join(office, ".opencode/plugins/office") }, state: { status: "active" } },
  ] } },
  "GET /api/skill": { status: 200, body: { data: [
    { id: "executor", name: "executor", path: runtimeSkill(office, "executor"), content: `Body ${sentinel}-INSTALLED-BODY` },
    { id: "hidden", name: "hidden", path: runtimeSkill(office, "hidden"), content: `Hidden body ${sentinel}-HIDDEN` },
    { id: "lonely", name: "lonely", path: join(office, ".agents/skills/lonely/SKILL.md"), content: "x" },
    { id: "report", name: "Report", path: "skill://report/SKILL.md", content: "y" },
  ] } },
  "GET /api/mcp": { status: 200, body: { data: [{ name: "office-executor", status: { status: "connected" } }, { name: "browse", status: { status: "failed" } }] } },
});

export const freshScenario = (office: string, factor = 4): Scenario => ({
  routes: {
    ...evidenceRoutes(office),
    "GET /api/model/default": { status: 200, body: { data: { providerID: "opencode", id: "big-pickle", settings: { apiKey: `${sentinel}-KEY` } } } },
    "POST /api/session": { status: 200, body: { data: { id: "ses_probe1", title: "office opencode context estimate" } } },
    "POST /api/session/ses_probe1/prompt": { status: 200, body: { data: { id: "msg_1", type: "user" } } },
    "GET /api/session/ses_probe1": { status: 200, body: { data: { id: "ses_probe1", location: { directory: office }, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } } },
    "GET /api/session/ses_probe1/message": { status: 200, body: { data: [] } },
    "GET /api/experimental/session/ses_probe1/instructions/entries": { status: 200, body: { data: [{ key: "executor", value: `${sentinel}-STORED` }] } },
    "DELETE /api/session/ses_probe1": { status: 200, body: {} },
  },
  before: usage(office, factor, false),
  after: usage(office, factor, true),
});

const step = (seq: number, prompt: number, delta: number, primary: string) => ({ seq, messageID: `msg_${seq}`, prompt, input: 100, output: 50, reasoning: 0, cacheRead: prompt - 100, cacheWrite: 0, delta, primary, label: `${sentinel}-STEP` });

/** A stored first turn: skill text, typed text and an image, then an OpenCode addition before the reply. */
export const firstTurnMessages = [
  { id: "msg_agent", type: "agent-switched", agent: "build" },
  { id: "msg_user1", type: "user", text: `Please help. ${sentinel}-TYPED`, skills: [{ id: "executor", name: "executor", text: `Attached skill. ${sentinel}-ATTACHED` }], files: [{ mime: "image/png", name: "shot.png", source: { type: "inline" }, data: `${sentinel}-BYTES`, bytes: 1234 }] },
  { id: "msg_synth1", type: "synthetic", text: `A reminder. ${sentinel}-SYNTHETIC`, description: "reminder" },
  { id: "msg_reply1", type: "assistant", content: [{ type: "text", text: `${sentinel}-REPLY` }] },
  { id: "msg_user2", type: "user", text: `Later. ${sentinel}-LATER` },
];

type Step = ReturnType<typeof step>;

/** A session's measured shape: `history` is each bucket's tokens beyond the initial context. */
export type SessionShape = {
  compactionCount?: number;
  window?: { measured: number; limit: number; compactionTrigger: number; lastOutput: number; lastReasoning: number };
  cache?: { last: { input: number; cacheRead: number; cacheWrite: number }; session: { input: number; cacheRead: number; cacheWrite: number }; misses: number };
  history?: Record<string, number>;
  steps?: Array<Step>;
};

const categoryOf = (source: string) => ({ "core/codemode": "cm_catalog", "core/mcp-guidance": "mcp", "core/skill-guidance": "skills", "core/instructions": "agents_local" })[source] ?? "baseline";

/** The raw index's system and tool parts, with the tool definitions' own estimate, as OpenCode lists them. */
const initialParts = (office: string) => {
  const { system, tools } = sections(office, 4, true);

  return [
    ...system.map(part => ({ slot: "system", category: categoryOf(part.source), tokens: part.tokens, ref: { kind: "system" } })),
    { slot: "tools", category: "cm_catalog", tokens: tools.reduce((sum, part) => sum + part.tokens, 0) + 3, ref: { kind: "tools" } },
  ];
};

/**
 * Usage as OpenCode 2.5.1 reports a long session: each bucket's total is complete, but its items are
 * only the largest few, here one item that leaves out the history entirely.
 */
function sessionUsage(office: string, shape: SessionShape) {
  const totals = new Map<string, number>();

  for (const part of initialParts(office)) {
    totals.set(part.category, (totals.get(part.category) ?? 0) + part.tokens);
  }

  for (const [category, tokens] of Object.entries(shape.history ?? {})) {
    totals.set(category, (totals.get(category) ?? 0) + tokens);
  }
  const buckets = [...totals].map(([id, tokens]) => ({ id, tokens, count: 99, items: [{ id: `${id}:top`, label: `${sentinel}-ITEM`, tokens: Math.min(tokens, 7), chars: 28, ref: { kind: "instruction" } }] }));
  const base = usage(office, 4, true).data;

  return {
    data: {
      ...base,
      sessionID: "ses_old1",
      compacted: (shape.compactionCount ?? 0) > 0,
      compactionCount: shape.compactionCount ?? 0,
      estimatedTotal: buckets.reduce((sum, bucket) => sum + bucket.tokens, 0),
      window: shape.window ?? base.window,
      cache: shape.cache ?? base.cache,
      buckets,
      steps: shape.steps ?? [],
    },
  };
}

/** Stored messages split into pages of `size`, followed by cursor. */
function messagePages(messages: Array<unknown>, size: number) {
  const routes: Record<string, Answer> = {};

  for (let at = 0, page = 0; at < messages.length || page === 0; at += size, page++) {
    const path = page === 0 ? "GET /api/session/ses_old1/message?order=asc&limit=50" : `GET /api/session/ses_old1/message?cursor=c${page}&limit=50`;
    const more = at + size < messages.length;

    routes[path] = { status: 200, body: { data: messages.slice(at, at + size), cursor: more ? { next: `c${page + 1}` } : {} } };
  }

  return routes;
}

export const sessionScenario = (office: string, shape: SessionShape, stored: Array<{ key: string; value: string }>, messages: Array<unknown> = firstTurnMessages, location = office): Scenario => ({
  routes: {
    ...evidenceRoutes(office),
    "GET /api/session": { status: 200, body: { data: [
      { id: "ses_old1", title: `${sentinel}-TITLE`, location: { directory: location }, time: { created: 1, updated: 1_797_140_000_000 }, model: { providerID: "openai", id: "gpt-6" }, tokens: { input: 0, output: 0, cache: { read: 0, write: 0 } } },
      { id: "ses_child", parentID: "ses_old1", title: "child", location: { directory: location }, tokens: { input: 0, output: 0, cache: { read: 0, write: 0 } } },
      { id: "ses_foreign", title: "elsewhere", location: { directory: "/elsewhere" }, tokens: { input: 0, output: 0, cache: { read: 0, write: 0 } } },
    ] } },
    "GET /api/session/active": { status: 200, body: { data: { ses_old1: { type: "busy" } } } },
    "GET /api/session/ses_old1": { status: 200, body: { data: { id: "ses_old1", title: `${sentinel}-TITLE`, model: { providerID: "openai", id: "gpt-6", variant: "low" }, location: { directory: location }, tokens: { input: 1, output: 1, cache: { read: 1, write: 1 } } } } },
    "GET /api/session/ses_foreign": { status: 200, body: { data: { id: "ses_foreign", location: { directory: "/elsewhere" }, tokens: { input: 0, output: 0, cache: { read: 0, write: 0 } } } } },
    "GET /api/experimental/session/ses_old1/context/usage": { status: 200, body: sessionUsage(office, shape) },
    "GET /api/experimental/session/ses_old1/instructions/entries": { status: 200, body: { data: stored } },
    "GET /api/experimental/session/ses_old1/context/raw": { status: 200, body: { data: { sessionID: "ses_old1", parts: [
      ...initialParts(office),
      { slot: "messages", category: "skills", tokens: 9, ref: { kind: "part", messageID: "msg_user1" } },
      { slot: "messages", category: "chat", tokens: 4, ref: { kind: "message", messageID: "msg_user1" } },
      { slot: "messages", category: "files", tokens: 300, ref: { kind: "part", messageID: "msg_user1" } },
    ] } } },
    ...messagePages(messages, 50),
  },
});

/** A measured session after one compaction, with history, cache and steps. */
export const measured: SessionShape = {
  compactionCount: 1,
  window: { measured: 42_310, limit: 160_000, compactionTrigger: 136_000, lastOutput: 0, lastReasoning: 0 },
  cache: { last: { input: 100, cacheRead: 42_210, cacheWrite: 0 }, session: { input: 4000, cacheRead: 36_000, cacheWrite: 0 }, misses: 0 },
  history: { shell: 9000, skills: 1000 },
  steps: [step(1, 9120, 0, "baseline"), step(2, 20_000, 10_880, "shell"), step(3, 42_310, 22_310, "files")],
};

/** `count` steps growing by 100 tokens each, as OpenCode's last-200 window of a longer session reports them. */
export const manySteps = (count: number, from = 50_000) => Array.from({ length: count }, (_, index) => step(index + 1000, from + index * 100, index === 0 ? 0 : 100, "shell"));

const command = () => {
  const found = definition.commands?.["opencode context"]?.result;

  if (found === undefined) {
    throw new Error("no opencode context command");
  }

  return found;
};

const inputs = (office: string, entries: Entries, args: ReadonlyArray<string>) => ({
  office: { dir: office, name: "test", launcher: "office" },
  entries,
  selected: new Set<string>(),
  args,
  settings: { executor_app: false, ignore_claude_synced_skills: true, ignore_skill_folders: [] },
  machineData: join(office, "../state"),
  updateExcluded: () => Effect.succeed([]),
});

const withEnv = <A, E, R>(effect: Effect.Effect<A, E, R>, home: string, caller: string) => Effect.provideService(effect, ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { HOME: home, OFFICE_CALLER_DIR: caller } }));

/** Runs the package's command as `office opencode context <args>` from `caller`, returning its text. */
export async function context(office: string, home: string, entries: Entries, args: ReadonlyArray<string>, caller = office): Promise<string> {
  const text = await run(withEnv(command()(inputs(office, entries, args)), home, caller));

  return typeof text === "string" ? text : text.exact;
}

/** Interrupt the live child only once it is waiting for usage, and await the command's finalizers. */
export async function contextInterrupted(office: string, home: string, entries: Entries): Promise<void> {
  const reading = Effect.sync(() => existsSync(join(home, ".opencode/bin/reading"))).pipe(
    Effect.repeat({ schedule: Schedule.spaced("10 millis"), until: Boolean }),
    Effect.timeout("3 seconds"),
  );
  const probe = withEnv(command()(inputs(office, entries, [])), home, office);
  await run(Effect.raceFirst(reading, probe.pipe(Effect.andThen(Effect.die("probe finished before interruption")))));
}

/** The message the command fails with. */
export async function contextFailure(office: string, home: string, entries: Entries, args: ReadonlyArray<string>, caller = office): Promise<string> {
  return (await failureOf(withEnv(command()(inputs(office, entries, args)), home, caller))).message;
}
