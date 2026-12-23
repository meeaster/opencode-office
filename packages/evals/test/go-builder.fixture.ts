// A separate process keeps the fake credential database and gateway local to this test.
import { Database } from "bun:sqlite";
import { mock } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeModelsKey, hostDb } from "../src/adapters/pricing.ts";
import { store } from "../src/adapters/store.ts";
import { id, object, parseCase, parseVariant } from "../src/core/parse.ts";

const [root, provider] = process.argv.slice(2);
assert.equal(hostDb, join(root, "home/host.db"));
const claude = provider === "claude-agent";
const leadHost = claude ? "api.anthropic.com" : "chatgpt.com";
const lead = claude ? "opus" : "gpt-6.1-terra";
const flash = "deepseek-v4.1-flash";
const expires = Date.now() + 3_600_000;
const db = new Database(hostDb, { create: true });
db.run("CREATE TABLE credential(integration_id,active,time_created,value)");
db.run("CREATE TABLE kv(key PRIMARY KEY,value)");
for (const name of ["opencode", "openai", "claude-agent"]) {
  const value =
    name === "claude-agent"
      ? { type: "external", methodID: "claude-login" }
      : { type: "oauth", access: "fake-" + name + "-access", refresh: "private-refresh", expires };
  db.run("INSERT INTO credential VALUES (?,1,1,?)", [name, JSON.stringify(value)]);
}
const models = [{ id: "opus", name: "opus", efforts: ["medium"], contextWindow: 200_000 }];
db.run("INSERT INTO kv VALUES (?,?)", [claudeModelsKey, JSON.stringify({ models })]);
const catalog = [
  [claude ? "anthropic" : provider, lead],
  ["opencode-go", flash],
].map(([name, model]) => ({
  info: { id: name },
  models: [{ id: model, cost: [{ input: 1, output: 2 }] }],
}));
db.run("INSERT INTO kv VALUES ('models-dev:v9:catalog',?)", [
  JSON.stringify({
    digest: "fake",
    base: Buffer.from(Bun.gzipSync(JSON.stringify(catalog))).toString("base64"),
  }),
]);
db.close();
mkdirSync(join(root, ".claude"), { recursive: true });
writeFileSync(
  join(root, ".claude/.credentials.json"),
  JSON.stringify({
    claudeAiOauth: {
      accessToken: "fake-claude-access",
      refreshToken: "private-refresh",
      expiresAt: expires,
      scopes: ["user:inference"],
      subscriptionType: "max",
    },
  }),
);

const containers = await import("../src/adapters/container.ts");
const open = containers.openBuilder;
const offline: typeof open = async (source, limits, route) => {
  assert.deepEqual(route.hosts, [leadHost, "opencode.ai"]);
  const agent = await open(source, limits, {
    ...route,
    script: join(import.meta.dir, "web-tools.fixture.mjs"),
    egress: false,
  });
  return {
    ...agent,
    // OpenCode 2.6 imports auth.json entries as stored credentials with a null active flag.
    async stop() {
      const imported =
        await agent.text(`bun -e 'const db = new (require("bun:sqlite").Database)("/home/session/opencode.db", {readonly:true});
        console.log(db.query("SELECT integration_id FROM credential ORDER BY integration_id").values().flat().join(","))'`);
      await agent.stop();
      assert.equal(imported.trim(), claude ? "claude-agent,opencode" : "openai,opencode");
    },
    async load(home) {
      await agent.load(home);
      const auth = await agent.text("cat /home/session/data/opencode/auth.json");
      assert.deepEqual(
        Object.keys(object(JSON.parse(auth))).sort(),
        claude ? ["opencode"] : ["openai", "opencode"],
      );
      assert(auth.includes("fake-opencode-access") && !auth.includes("private-refresh"));
      const login = await agent.text("cat /home/session/.claude/.credentials.json");
      assert.equal(login.includes("fake-claude-access"), claude);
      assert(!login.includes("private-refresh"));
      assert.equal(auth.includes("fake-openai-access"), !claude);
      const denied = claude ? "chatgpt.com" : "api.anthropic.com";
      const result = await agent.text(`bun -e 'for(const host of ["${denied}","example.org"]) {
      try {await fetch("http://"+host+":8080",{signal:AbortSignal.timeout(1500)});process.exit(1)}catch{}
    } console.log("blocked")'`);
      assert.equal(result.trim(), "blocked");
    },
  };
};
await mock.module("../src/adapters/container.ts", () => ({ ...containers, openBuilder: offline }));
const { buildRunner, buildLaunch, isBuild } = await import("../src/adapters/builds.ts");
assert.equal(containers.openBuilder, offline);
const dir = join(root, "evals/definitions/greeter");
const task = parseCase(JSON.parse(readFileSync(join(dir, "cases/greeting.yaml"), "utf8")));
assert(isBuild(task));
const variant = parseVariant({
  id: "pair",
  model: provider + "/" + lead + "#medium",
  builder: "opencode-go/" + flash + "#high",
  environment: {
    kind: "minimal",
    skills: [],
    instructions: [],
    mcps: [],
    projectConfig: "inherit",
  },
});
const launch = buildLaunch(root, variant);
const providers = {
  [provider]: {
    models: {},
    settings: { baseURL: "http://" + leadHost + ":8080" + (claude ? "" : "/v1") },
  },
  "opencode-go": {
    name: "OpenCode Go",
    package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL: "http://opencode.ai:8080/v1" },
    models: {
      [flash]: {
        name: flash,
        variants: [{ id: "high" }],
        limit: { context: 64_000, output: 8000 },
        cost: { input: 1, output: 2 },
      },
    },
  },
};
Object.assign(launch.settings, { providers });
const storage = store(join(root, "evals"), id("go-" + provider));
await using runner = buildRunner(root);
const noop = () => {};
const { build, fault } = await runner.build(
  dir,
  task,
  variant,
  launch,
  "greeting__pair__rep-1",
  storage,
  noop,
  noop,
  noop,
);
process.stdout.write(JSON.stringify({ build, fault }));
