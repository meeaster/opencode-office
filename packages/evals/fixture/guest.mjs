import { serve, spawnSync, sleep } from "bun";
import fs from "node:fs";
import { Database } from "bun:sqlite";
const task = JSON.parse(process.env.REQUEST);
const read = (p) => fs.readFileSync(p, "utf8");
const headers = {
  "Content-Type": "application/json",
  "x-opencode-directory": encodeURIComponent("/state/work"),
  authorization:
    "Basic " + Buffer.from("opencode:" + read("/state/password").trim()).toString("base64"),
};
async function api(path, body) {
  const r = await fetch("http://127.0.0.1:4096/api/" + path, {
    headers,
    method: body ? "POST" : "GET",
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(2500),
  });
  if (!r.ok) {
    throw Error(path + " " + r.status);
  }
  return r.json();
}
const git = (...args) => {
  const result = spawnSync(["git", ...args], {
    cwd: "/state/work/repo",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    },
  });
  if (result.exitCode) {
    throw Error(result.stderr.toString());
  }
  return result.stdout.toString().trim();
};
let ref;
if (!task.judge) {
  git("init", "-q", "-b", "main");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "Shipping policy",
  );
  ref = git("rev-parse", "HEAD");
}
const calls = [];
function reply(body) {
  const text = JSON.stringify(body.messages);
  const tools = body.messages.filter((m) => m.role === "tool");
  if (task.judge) {
    return task.reply;
  }
  if (
    body.messages.some(
      (m) => m.role === "user" && m.content.includes("Inspect the shipping function"),
    )
  ) {
    if (!tools.length) {
      return [
        "execute",
        { code: 'return await tools.read({path:"/state/work/repo/shipping.js"})' },
      ];
    }
    return "Shipping uses a strict greater-than comparison.";
  }
  if (!tools.length) {
    return ["skill", { id: "code-review" }];
  }
  if (tools.length === 1) {
    return [
      "execute",
      { code: 'return await tools.read({path:"/state/inputs/skills/code-review/guide.txt"})' },
    ];
  }
  if (tools.length === 2) {
    return [
      "subagent",
      {
        agent: "general",
        description: "Check shipping rule",
        prompt: "Inspect the shipping function in repo/shipping.js.",
      },
    ];
  }
  if (!body.messages.some((m) => m.role === "user" && m.content.includes("background-result"))) {
    return "Waiting for the source check.";
  }
  return text.includes("Test equality")
    ? "At exactly 50, shipping.js charges a fee. Use >= to honor the inclusive threshold."
    : "No findings.";
}
const provider = serve({
  hostname: "127.0.0.1",
  port: 4856,
  async fetch(request) {
    const raw = await request.text();
    const body = JSON.parse(raw);
    if (
      request.method !== "POST" ||
      new URL(request.url).pathname !== "/v1/chat/completions" ||
      !body.stream ||
      body.model !== task.model ||
      calls.length >= 10 ||
      (task.judge && body.tools?.length)
    ) {
      return new Response("Unexpected request", { status: 400 });
    }
    const result = reply(body);
    const tool = Array.isArray(result);
    const delta = tool
      ? {
          tool_calls: [
            {
              index: 0,
              id: "call_" + calls.length,
              type: "function",
              function: { name: result[0], arguments: JSON.stringify(result[1]) },
            },
          ],
        }
      : { content: result };
    const response =
      [{ role: "assistant", ...delta }, {}]
        .map(
          (part, i) =>
            "data: " +
            JSON.stringify({
              id: "fixture",
              created: 0,
              model: body.model,
              object: "chat.completion.chunk",
              choices: [
                { delta: part, index: 0, finish_reason: i ? (tool ? "tool_calls" : "stop") : null },
              ],
              usage: i
                ? { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }
                : undefined,
            }) +
            "\n\n",
        )
        .join("") + "data: [DONE]\n\n";
    calls.push({ raw, response });
    return new Response(response, { headers: { "content-type": "text/event-stream" } });
  },
});
let inventory,
  stable = 0;
for (let i = 0; i < 80 && stable < 4; i++) {
  await sleep(150);
  try {
    const { data, location } = await api("skill");
    inventory = data.map((x) => x.id).sort();
    const skill = data.find((x) => x.id === "code-review");
    if (
      location.directory === "/state/work" &&
      inventory.length === (task.judge ? 3 : 4) &&
      ["opencode", "report", "browser"].every((id) => inventory.includes(id)) &&
      (task.judge
        ? !skill
        : skill?.path === "/state/inputs/skills/code-review/SKILL.md" &&
          read(skill.path).includes(skill.content.trim()))
    ) {
      stable++;
    } else {
      stable = 0;
    }
  } catch {
    stable = 0;
  }
}
if (stable < 4) {
  throw Error("Inventory " + inventory);
}
const files = task.judge
  ? Object.fromEntries(
      ["inputs/skills", "work"].flatMap((dir) =>
        fs.readdirSync("/state/" + dir).map((name) => [dir + "/" + name, true]),
      ),
    )
  : Object.fromEntries(
      [
        "inputs/skills/code-review/SKILL.md",
        "inputs/skills/code-review/guide.txt",
        "work/repo/shipping.js",
      ].map((path) => [path, read("/state/" + path)]),
    );
const version = (await api("info")).version;
const model = { providerID: "simulated", id: task.model, variant: task.variant };
const {
  data: { id },
} = await api("session", { title: task.model, model });
const db = new Database("/state/run.db", { readonly: true });
const startedAt = Date.now();
await api("session/" + id + "/prompt", { text: task.prompt, delivery: "steer" });
const deadline = startedAt + 18_000;
const state = db.query(
  "select id,parent_id parent,time_created created,time_busy busy,time_idle idle from session_v2",
);
const tail = db.query(
  "select type,data from session_message where session_id=? order by seq desc limit 3",
);
function finished(s) {
  const [idle, reply, input] = tail.all(s.id);
  if (idle?.type !== "idle" || reply?.type !== "assistant") {
    return false;
  }
  const end = JSON.parse(idle.data);
  const answer = JSON.parse(reply.data);
  // A reviewer goes idle once before receiving the background result.
  return (
    end.outcome === "succeeded" &&
    end.time.created === s.idle &&
    answer.finish === "stop" &&
    answer.time.completed <= s.idle &&
    (task.judge || s.id !== id || input?.type === "synthetic")
  );
}
let sessions;
while (true) {
  const rows = state.all();
  if (Date.now() >= deadline) {
    throw Error(
      `Timed out after 18s waiting for ${task.judge ? "judge" : "child and final reviewer"} completion`,
    );
  }
  if (rows.length === (task.judge ? 1 : 2) && rows.every(finished)) {
    sessions = rows;
    break;
  }
  await sleep(50);
}
for (const s of sessions) {
  s.messages = db
    .query("select id,type,data from session_message where session_id=? order by seq")
    .all(s.id);
  for (const m of s.messages) {
    const { time, text, outcome, agent, model, tokens, finish } = JSON.parse(m.data);
    m.data = { time, text, outcome, agent, model, tokens, finish };
    m.parts = db
      .query("select type,data from session_part where message_id=? order by ordinal")
      .all(m.id)
      .map((p) => ({ type: p.type, ...JSON.parse(p.data) }));
  }
}
const root = sessions.find((s) => s.id === id);
const output = root.messages
  .findLast((m) => m.type === "assistant")
  ?.parts.find((p) => p.type === "text")?.text;
await provider.stop(true);
process.stdout.write(
  JSON.stringify({
    output,
    files,
    version,
    inventory,
    stable,
    ref,
    id,
    startedAt,
    wallMs: root.idle - startedAt,
    elapsedMs: root.idle - task.started,
    sessions,
    calls,
    status: task.judge ? null : git("status", "--porcelain"),
    finalRef: task.judge ? null : git("rev-parse", "HEAD"),
  }),
);
db.close();
