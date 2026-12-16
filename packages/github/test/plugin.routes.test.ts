import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Mcp } from "@opencode/plugin/effect";
import type { MCPEditor } from "@opencode/plugin/effect/mcp";
import { Effect, Redacted, Schema } from "effect";
import type { Host, HostMachine } from "@office/core/sdk";
import { run } from "../../../test/support/effect.ts";
import { mcpEditor, officePlugin, skillEditor, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { HostedPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { Host as PluginHost } from "../plugin/index.ts";
import { storeValue } from "../../secrets/store.ts";
import { identity, recipient, sopsConfig, applyHostSops } from "../../secrets/test/sops.fixture.ts";
import integration from "../executor.ts";
import definition from "../office.ts";

const scratch = mkdtempSync(join(tmpdir(), "github-routes-"));

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const settings = definition.settings;

if (settings === undefined) {
  throw new Error("the github package declares its settings");
}
const declared = settings;

type Routes = { opencode_mcp?: boolean; executor_app?: boolean; readonly?: boolean; act?: boolean };

const tokenPattern = "^(github_pat_|ghp_|gho_|ghu_|ghs_)|^[a-f0-9]{40}$";

const applied = (routes: Routes) => Schema.decodeUnknownSync(declared)(routes);

test("the direct route and act are on by default; the Executor app and read-only mode are off", () => {
  expect(applied({})).toEqual({ opencode_mcp: true, executor_app: false, readonly: false, act: true });
});

const registered = { dispose: Effect.void };

const store = (office: string, value: string) => run(storeValue(office, "secrets/provided/github.enc.json", "GITHUB_TOKEN", Redacted.make(value), { sops: "sops", identity: identity() }));

/**
 * The delivered plugin in an office that applied `routes`, with `token` stored as GITHUB_TOKEN (none
 * for ""), encrypted to `recipientFile`'s identity, by default this machine's. `servers()` runs the
 * MCP transform again; `reloaded` resolves on the next MCP reload.
 */
async function start(routes: Routes, name: string, { token = "github_pat_stored", recipientFile }: { token?: string; recipientFile?: string } = {}) {
  const office = join(scratch, name);
  const loaded = await officePlugin<PluginHost>("github", office, { github: applied(routes) }, "b".repeat(64));
  const { state } = await applyHostSops(office);

  if (recipientFile !== undefined) {
    sopsConfig(office, recipient(join(state, recipientFile)));
  }
  if (token !== "") {
    await store(office, token);
  }
  return connect(office, loaded);
}

async function connect(office: string, loaded: HostedPlugin<PluginHost>) {
  const transforms: Array<(editor: MCPEditor) => void> = [];
  let skill = "";
  let reloaded = Promise.withResolvers<void>();

  const close = await startPlugin(loaded, {
    skill: { transform: add => Effect.sync(() => (add(skillEditor(info => { skill = info.content; })), registered)), reload: () => Effect.void },
    mcp: {
      transform: edit => Effect.sync(() => (transforms.push(edit), registered)),
      reload: () => Effect.sync(() => reloaded.resolve()),
    },
  });

  const servers = () => {
    const found = new Map<string, Mcp.ServerConfig>();

    for (const edit of transforms) {
      edit(mcpEditor((name, server) => { found.set(name, server); }));
    }

    return found;
  };

  const sections = () => [...skill.matchAll(/^## (.+)$/gm)].map(match => match[1]);
  const connection = () => skill.slice(skill.indexOf("## This office's GitHub"));
  const nextReload = () => {
    reloaded = Promise.withResolvers<void>();

    return reloaded.promise;
  };

  return { office, close, servers, sections, connection, nextReload, skill: () => skill };
}

/** What the plugin registers once loaded, then closed. */
async function plugin(routes: Routes, name: string, options?: { token?: string; recipientFile?: string }) {
  const started = await start(routes, name, options);
  const servers = started.servers();

  await started.close();

  return { servers, sections: started.sections(), connection: started.connection(), skill: started.skill() };
}

test("by default the github server connects to GitHub's remote MCP server with the stored token as its bearer, without read-only mode", async () => {
  const { servers, sections, skill } = await plugin({}, "default", { token: "github_pat_SENTINEL" });

  expect([...servers.keys()]).toEqual(["github"]);
  expect(servers.get("github")).toEqual({ type: "remote", url: "https://api.githubcopilot.com/mcp/", oauth: false, headers: { Authorization: "Bearer github_pat_SENTINEL" } });
  expect(sections).toEqual(["With the token", "Workflows", "Running workflows locally (act)", "This office's GitHub"]);
  expect(skill).not.toContain("SENTINEL");
});

test("a fresh GitHub plugin gets the read-only header and skill together while a held transform keeps its binding", async () => {
  const held = await start({}, "readonly");
  try {
    const next = await officePlugin<PluginHost>("github", held.office, { github: applied({ readonly: true }) }, "c".repeat(64));
    const fresh = await connect(held.office, next);
    try {
      expect(fresh.servers().get("github")).toEqual({ type: "remote", url: "https://api.githubcopilot.com/mcp/", oauth: false, headers: { Authorization: "Bearer github_pat_stored", "X-MCP-Readonly": "true" } });
      expect(fresh.connection()).toContain("read tools only");
      expect(held.servers().get("github")).toMatchObject({ headers: { Authorization: "Bearer github_pat_stored" } });
      expect(held.servers().get("github")).not.toHaveProperty("headers.X-MCP-Readonly");
    } finally {
      await fresh.close();
    }
  } finally {
    await held.close();
  }
});

test("with no token stored there is no server, and the skill names the command that provides it", async () => {
  const { servers, connection } = await plugin({}, "token-missing", { token: "" });

  expect(servers.size).toBe(0);
  expect(connection).toContain("`office secrets set github GITHUB_TOKEN`");
});

test("with a token this machine can't decrypt there is no server, and the skill says it can't be decrypted here", async () => {
  const { servers, connection } = await plugin({}, "token-locked", { token: "github_pat_SENTINEL", recipientFile: "elsewhere.txt" });

  expect(servers.size).toBe(0);
  expect(connection).toContain("can't be decrypted here");
  expect(connection).not.toContain("SENTINEL");
});

test("a replaced token reaches the server after the reload the plugin asks for, without a restart", async () => {
  const started = await start({}, "token-replaced", { token: "github_pat_first" });

  try {
    expect(started.servers().get("github")).toMatchObject({ headers: { Authorization: "Bearer github_pat_first" } });
    const reloaded = started.nextReload();

    await store(started.office, "github_pat_second");
    await reloaded;
    expect(started.servers().get("github")).toMatchObject({ headers: { Authorization: "Bearer github_pat_second" } });
  } finally {
    await started.close();
  }
});

test("opencode_mcp off: no server even with a stored token; the skill drops the token's section", async () => {
  const off = await plugin({ opencode_mcp: false, executor_app: true }, "executor-only");

  expect(off.servers.size).toBe(0);
  expect(off.sections).toEqual(["Through Executor", "Workflows", "Running workflows locally (act)", "This office's GitHub"]);
  expect(off.connection).toContain("There is no `github` MCP server.");

  const neither = await plugin({ opencode_mcp: false }, "neither");

  expect(neither.sections).toEqual(["Workflows", "Running workflows locally (act)", "This office's GitHub"]);
  expect(neither.connection).toContain("this session has no tools for GitHub's API");
});

test("with the Executor app as well, both are registered and described, and the skill prefers the server", async () => {
  const { servers, sections, connection } = await plugin({ executor_app: true }, "both");

  expect([...servers.keys()]).toEqual(["github"]);
  expect(sections).toEqual(["With the token", "Through Executor", "Workflows", "Running workflows locally (act)", "This office's GitHub"]);
  expect(connection).toContain("Use the `github` MCP server's tools when this session has them");
});

test("with act off, the skill drops its act section", async () => {
  const { sections } = await plugin({ act: false }, "act-off");

  expect(sections).toEqual(["With the token", "Workflows", "This office's GitHub"]);
});

interface Added {
  readonly secrets: Array<unknown>;
  readonly apps: Array<unknown>;
  readonly tools: Array<string>;
}

const decodeTool = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, minimum: Schema.String }));

/** The providers setup requires with `given`, as office.ts gives them, and what it and the executor adapter add to each registry. */
async function setUp(given: Routes): Promise<Added & { requires: Array<string> }> {
  const requires: Array<string> = [];
  const added: Added = { secrets: [], apps: [], tools: [] };
  const inputs = {
    settings: applied(given),
    machineData: "/no-such-state/data/github",
    registry: () => Effect.void,
    add: (registry: { id: string }, value: unknown) => Effect.sync(() => {
      if (registry.id === "secrets") {
        added.secrets.push(value);
      }
      if (registry.id === "executor.apps") {
        added.apps.push(value);
      }
      if (registry.id === "tools.requirements") {
        const tool = decodeTool(value);

        added.tools.push(`${tool.name}@${tool.minimum}`);
      }
    }),
    providers: { selected: () => true, require: (provider: string, what: string) => Effect.sync(() => void requires.push(`${what} needs ${provider}`)) },
  };

  await run(definition.setup?.(inputs) ?? Effect.void);
  await run(integration.setup(inputs));

  return { requires, ...added };
}

test("GITHUB_TOKEN is declared only while the direct route is on, and only executor_app needs and offers the Executor app", async () => {
  const token = {
    name: "GITHUB_TOKEN",
    label: "GitHub token",
    guide: "Create a fine-grained token at https://github.com/settings/personal-access-tokens for the repositories sessions may use, with read-only permissions if the office should only read. It starts with github_pat_.",
    pattern: tokenPattern,
  };

  expect(await setUp({})).toMatchObject({ requires: [], secrets: [token], apps: [] });
  expect(await setUp({ opencode_mcp: false })).toMatchObject({ requires: [], secrets: [], apps: [] });
  expect(await setUp({ executor_app: true })).toMatchObject({ requires: ["executor_app needs executor"], secrets: [token], apps: [{ directory: "executor-app" }] });
  expect(await setUp({ executor_app: true, opencode_mcp: false })).toMatchObject({ requires: ["executor_app needs executor"], secrets: [], apps: [{ directory: "executor-app" }] });
});

const host: Host = { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } };

const machine: HostMachine = { consented: false, environmentDigest: () => Effect.succeed(""), unattended: () => Effect.succeed({ path: [], environment: [] }) };

const linters = ["actionlint@1.7.12", "shellcheck@0.11.0", "zizmor@1.33.1"];

test("the workflow linters are always required, and act unless act is off", async () => {
  expect((await setUp({})).tools).toEqual([...linters, "act@0.2.99"]);
  expect((await setUp({ opencode_mcp: false })).tools).toEqual([...linters, "act@0.2.99"]);
  expect((await setUp({ act: false })).tools).toEqual(linters);
});

test("with act on, office check runs docker info and warns naming Docker only when it fails; with act off it runs nothing", async () => {
  const bin = join(scratch, "fake-docker");
  const calls = join(bin, "calls");

  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "$*" >> ${calls}\nexit "$FAKE_DOCKER_STATUS"\n`, { mode: 0o755 });

  const check = async (act: boolean, status: number) => {
    rmSync(calls, { force: true });
    const previous = { PATH: process.env.PATH, FAKE_DOCKER_STATUS: process.env.FAKE_DOCKER_STATUS };

    process.env.PATH = `${bin}:${previous.PATH}`;
    process.env.FAKE_DOCKER_STATUS = String(status);
    try {
      const problems = await run(definition.check!({ office: { dir: scratch, name: "test", launcher: "office" }, entries: () => [], settings: applied({ act }), machineData: join(scratch, "machine"), host, machine }));

      return { problems, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
    } finally {
      process.env.PATH = previous.PATH;
      if (previous.FAKE_DOCKER_STATUS === undefined) {
        delete process.env.FAKE_DOCKER_STATUS;
      } else {
        process.env.FAKE_DOCKER_STATUS = previous.FAKE_DOCKER_STATUS;
      }
    }
  };

  expect(await check(false, 1)).toEqual({ problems: [], calls: [] });
  expect(await check(true, 0)).toEqual({ problems: [], calls: ["info"] });
  expect(await check(true, 1)).toEqual({ problems: [{ level: "warning", message: expect.stringContaining("Docker") }], calls: ["info"] });
});

test("the token's pattern takes the prefixes GitHub's MCP server accepts and refuses anything else", () => {
  const pattern = new RegExp(tokenPattern);

  for (const value of ["github_pat_11ABC", "ghp_abc", "gho_abc", "ghu_abc", "ghs_abc", "0123456789abcdef0123456789abcdef01234567"]) {
    expect(pattern.test(value)).toBe(true);
  }
  for (const value of ["ghr_abc", "dpk_abc", "Bearer ghp_abc", "token"]) {
    expect(pattern.test(value)).toBe(false);
  }
});
