// Runs in a build image without a network and plays both providers, to record the tools they are
// offered and whether a script can reach the web. Prints one JSON object.
import { Database } from "bun:sqlite";
import { gunzipSync } from "bun";
import { mkdirSync, writeFileSync } from "node:fs";

const [model, settings, modelsKey] = process.argv.slice(2);
const gateway = !!process.env.EVALS_GATEWAY_HOSTS;
const own = gateway ? { agents: { builder: true } } : JSON.parse(settings);
const team = own.agents?.builder;
const claude = model?.startsWith("claude-agent/");
const at = "http://127.0.0.1:8080";
const script = `const say = async (f) => { try { return "worked " + (await f()) } catch (e) { return String(e) } };
return JSON.stringify({ listed: Object.keys(tools), search: await say(() => tools.websearch({ query: "x" })), fetch: await say(() => fetch("${at}/fetched")) });`;
let fetched = false;
let turns = [];
const stream = (events) =>
  new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
function messages(body, call) {
  const name = body.tools.find((t) => t.name.endsWith(team ? "subagent" : "execute"))?.name;
  const [content_block, delta] =
    call && name
      ? [
          { type: "tool_use", id: "toolu_1", name, input: {} },
          {
            type: "input_json_delta",
            partial_json: JSON.stringify(team ? brief : { code: script }),
          },
        ]
      : [
          { type: "text", text: "" },
          { type: "text_delta", text: "Done." },
        ];
  const message = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: body.model,
    content: [],
    stop_reason: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  return stream([
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: call && name ? "tool_use" : "end_turn" },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ]);
}
const brief = { agent: "builder", description: "Check work", prompt: "Say done." };
function responses(body, call) {
  const item = call
    ? team
      ? {
          type: "function_call",
          id: "fc_1",
          call_id: "call_1",
          name: "subagent",
          arguments: JSON.stringify(brief),
        }
      : { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "execute", input: script }
    : {
        type: "message",
        id: "msg_1",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Done.", annotations: [] }],
      };
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
  const response = { id: "resp_1", object: "response", model: body.model, output: [item], usage };
  return stream([
    { type: "response.created", response: { ...response, output: [] } },
    { type: "response.output_item.added", output_index: 0, item },
    ...(call
      ? []
      : [
          {
            type: "response.output_text.delta",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            delta: "Done.",
          },
        ]),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { ...response, status: "completed" } },
  ]);
}
Bun.serve({
  hostname: gateway ? "0.0.0.0" : "127.0.0.1",
  port: 8080,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    fetched ||= pathname === "/fetched";
    const data = new Uint8Array(await request.arrayBuffer());
    const body = JSON.parse(
      new TextDecoder().decode(data[0] === 31 ? gunzipSync(data) : data) || "{}",
    );
    if (gateway && pathname.endsWith("/chat/completions")) {
      const chunk = {
        id: "flash",
        object: "chat.completion.chunk",
        model: body.model,
        created: 1,
        choices: [
          { index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      };
      return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (!body.tools?.length) {
      return Response.json({ data: [] });
    }
    turns.push(body);
    const call = turns.length === 1;
    return pathname.endsWith("/messages") ? messages(body, call) : responses(body, call);
  },
});

if (gateway) {
  process.stdout.write("ready\n");
  await new Promise(() => {});
}
const home = "/tmp/home";
const env = {
  PATH: process.env.PATH,
  HOME: home,
  OPENCODE_DB: `${home}/opencode.db`,
  OPENCODE_CONFIG_DIR: `${home}/config`,
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
};
async function run(command, extra) {
  turns = [];
  fetched = false;
  const child = Bun.spawn(command, {
    cwd: "/work/repo",
    env: { ...env, ...extra },
    stdin: new Blob(["Say done."]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const [out, error] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const [first, second] = turns;
  return {
    // Hosted tools have a type and sometimes no name.
    child: turns
      .filter((t) => t.model !== first.model)
      .flatMap((t) => t.tools.map((tool) => tool.name)),
    tools: (first?.tools ?? []).map((t) => t.name ?? t.type),
    types: [...new Set((first?.tools ?? []).map((t) => t.type ?? "function"))],
    // Claude Code can name a tool in the conversation and load it later.
    mentions: /web[ _-]?(search|fetch)/i.test(JSON.stringify(first ?? "")),
    answered: second !== undefined,
    fetched,
    log: (out + error).slice(-2000),
  };
}
const provider = model.split("/")[0];
mkdirSync(env.OPENCODE_CONFIG_DIR, { recursive: true });
writeFileSync(
  `${env.OPENCODE_CONFIG_DIR}/opencode.json`,
  JSON.stringify({
    ...own,
    providers: team
      ? {
          openai: { settings: { baseURL: `${at}/v1`, apiKey: "none" } },
          "claude-agent": { settings: { baseURL: at } },
        }
      : {
          [provider]: {
            settings: claude ? { baseURL: at } : { baseURL: `${at}/v1`, apiKey: "none" },
          },
        },
  }),
);
if (claude || team) {
  mkdirSync(`${home}/.claude`);
  const claudeAiOauth = {
    accessToken: "none",
    refreshToken: "",
    expiresAt: Date.now() + 3_600_000,
    scopes: ["user:inference"],
    subscriptionType: "max",
  };
  writeFileSync(`${home}/.claude/.credentials.json`, JSON.stringify({ claudeAiOauth }));
  const login = "auth login claude-agent --method claude-login --standalone".split(" ");
  Bun.spawnSync(["opencode", ...login], { cwd: "/work/repo", env, stdin: "ignore" });
  const name = (claude ? model : team.model).split("/")[1].split("#")[0];
  const models = [{ id: name, name, efforts: ["medium"], contextWindow: 200_000 }];
  const db = new Database(env.OPENCODE_DB);
  db.run("INSERT OR REPLACE INTO kv (key,value,time_created,time_updated) VALUES (?,?,1,1)", [
    modelsKey,
    JSON.stringify({ models }),
  ]);
  db.close();
}
const opencode = await run([
  "opencode",
  "run",
  "--standalone",
  "--format",
  "json",
  ...(team ? ["--agent", "orchestrator"] : []),
  "--model",
  model,
]);
// A builder has a shell and its sign-in, so it could start Claude Code itself.
const direct = claude && !team ? await run(["claude", "-p"], { ANTHROPIC_BASE_URL: at }) : null;
console.log(JSON.stringify({ opencode, direct }));
process.exit(0);
