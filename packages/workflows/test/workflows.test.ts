// The workflows package: what sync seeds, what its plugin registers and answers, and what check warns about.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Location } from "@opencode/plugin/effect";
import { Skill } from "@opencode/plugin/effect";
import type { SessionContext } from "@opencode/plugin/effect/session";
import { Agent, Model, Tool } from "@opencode/plugin/effect";
import type { PermissionEvaluation } from "@opencode/plugin/effect/permission";
import type { SkillEditor } from "@opencode/plugin/effect/skill";
import type { ToolEditor } from "@opencode/plugin/effect/tool";
import { Effect, Schema, Stream } from "effect";

import { sync } from "../../../src/commands/sync.ts";
import { run } from "../../../test/support/effect.ts";
import { readOffice } from "../../../test/support/office.ts";
import { hookHandler, officePlugin, promptEvent, MessageID, SessionID, settle, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import { recordSharedTools } from "../../../test/support/sync.fixture.ts";
import definition from "../office.ts";
import type { Host } from "../plugin/index.ts";
import { text } from "../plugin/index.ts";
import { afterTheRun, parseWorkflow } from "../workflow.ts";

const caller: Tool.Context = {
  tool: { call: name => Effect.die(`unexpected tool call: ${name}`) },
  sessionID: Schema.decodeUnknownSync(SessionID)("ses_caller"),
  agent: Schema.decodeUnknownSync(Agent.ID)("build"),
  messageID: Schema.decodeUnknownSync(MessageID)("msg_caller"),
  id: Schema.decodeUnknownSync(Tool.CallID)("call_caller"),
  progress: () => Effect.void,
};

const scratch: Array<string> = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function temporary() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "workflows-package-")));

  scratch.push(dir);

  return dir;
}

function write(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const toolEditor = (add: (tool: Tool.Info) => void): ToolEditor => ({ add, get: () => undefined, list: () => [], namespace: () => {}, update: () => {}, remove: () => {} });

const workflow = (description: string | undefined, approval?: string) =>
  ["---", ...(description === undefined ? [] : [`description: ${description}`]), ...(approval === undefined ? [] : ["metadata:", `  office/approval: ${approval}`]), "---", "Steps.", ""].join("\n");

test("a workflow asks unless it allows, takes its name from the frontmatter and its ID from the folder", () => {
  expect(parseWorkflow("demo", workflow("Demo. Use when asked."))).toEqual({ id: "demo", name: "demo", description: "Demo. Use when asked.", approval: "ask", content: "Steps.\n" });
  expect(parseWorkflow("demo", "---\nname: Demo deploy\ndescription: Deploy.\nmetadata:\n  office/approval: allow\n---\nBody\n")).toMatchObject({ name: "Demo deploy", approval: "allow" });
  expect(parseWorkflow("demo", workflow("Demo.", "maybe"))).toMatchObject({ approval: "ask", unknownApproval: "maybe" });
  expect(parseWorkflow("demo", "No frontmatter.\n")).toEqual({ id: "demo", name: "demo", approval: "ask", content: "No frontmatter.\n" });
  expect(parseWorkflow("demo", "---\ndescription: [unterminated\n---\nBody\n")).toMatchObject({ approval: "ask", unreadable: expect.any(String) });
});

test("sync seeds workflows/AGENTS.md in an office without one and leaves an existing one as it is", async () => {
  const seeded = temporary();
  const kept = temporary();

  for (const dir of [seeded, kept]) {
    write(join(dir, "office.yaml"), "name: test\nopencode: { url: http://127.0.0.1:49374 }\npackages:\n  - name: workflows\n");
    recordSharedTools(dir);
  }
  write(join(kept, "workflows/AGENTS.md"), "# Our own\n");

  await run(sync(await readOffice(seeded)));
  await run(sync(await readOffice(kept)));

  expect(readFileSync(join(seeded, "workflows/AGENTS.md"), "utf8")).toBe(readFileSync(join(import.meta.dir, "../seed/workflows/AGENTS.md"), "utf8"));
  expect(readFileSync(join(kept, "workflows/AGENTS.md"), "utf8")).toBe("# Our own\n");
  expect(readFileSync(join(seeded, ".opencode/plugins/workflows/index.js"), "utf8")).toContain("# Workflows");
});

test("check warns about a workflow whose ID is another skill's, one without a description and an unknown approval, and passes good ones", async () => {
  const dir = temporary();

  write(join(dir, "workflows/AGENTS.md"), "# Workflows\n");
  write(join(dir, "workflows/demo-ask/skill/SKILL.md"), workflow("Ask. Use when asked."));
  write(join(dir, "workflows/demo-allow/skill/SKILL.md"), workflow("Allow. Use when asked.", "allow"));
  write(join(dir, "workflows/clash/skill/SKILL.md"), workflow("Clash."));
  write(join(dir, ".agents/skills/team/clash/SKILL.md"), workflow("A normal skill, grouped in a folder."));
  write(join(dir, "workflows/write-workflow/skill/SKILL.md"), workflow("Clashes with the package's skill."));
  write(join(dir, ".office/packages/workflows/skills/write-workflow/SKILL.md"), workflow("Write one."));
  write(join(dir, "workflows/bare/skill/SKILL.md"), workflow(undefined));
  write(join(dir, "workflows/odd/skill/SKILL.md"), workflow("Odd.", "maybe"));

  for (const id of ["demo-ask", "demo-allow", "clash", "write-workflow", "bare", "odd"]) {

    write(join(dir, "workflows", id, "README.md"), "Overview.");
  }
  write(join(dir, "workflows/old/SKILL.md"), workflow("Old location."));
  write(join(dir, "workflows/missing/skill/SKILL.md"), workflow("No guide."));
  write(join(dir, "workflows/_shared/demo-ask/SKILL.md"), workflow("Shared."));

  const problems = await run(definition.check!({
    office: { dir, name: "test", launcher: "office" },
    machineData: join(dir, "runtime/data/workflows"),
    settings: {},
    entries: () => [],
    host: { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } },
  }));

  expect(problems).toEqual([
    { level: "warning", message: "workflows/bare/skill/SKILL.md has no description, so workflow_search can match it only by its ID and name" },
    { level: "warning", message: `workflows/clash/skill/SKILL.md: the ID clash is also a skill in ${join(dir, ".agents/skills")}; the workflow is left out when OpenCode registers that skill first. Rename the workflow's folder` },
    { level: "warning", message: "workflows/missing/README.md is missing; explain the workflow in plain English" },
    { level: "warning", message: "workflows/odd/skill/SKILL.md: metadata.office/approval is \"maybe\", not ask or allow; loading it asks" },
    { level: "warning", message: "workflows/old/skill/SKILL.md is missing; put the workflow entrypoint here" },
    { level: "warning", message: `workflows/write-workflow/skill/SKILL.md: the ID write-workflow is also a skill in ${join(dir, ".office/packages/workflows/skills")}; the workflow is left out when OpenCode registers that skill first. Rename the workflow's folder` },
  ]);
});

test("the plugin registers workflows out of the skill list and write-workflow in it, searches only workflows, asks before an ask workflow loads, follows edits and adds the Workflows section", async () => {
  const office = temporary();

  write(join(office, "workflows/demo-ask/skill/SKILL.md"), workflow("Deploy the demo. Use when asked to deploy the demo."));
  write(join(office, "workflows/demo-allow/skill/SKILL.md"), "---\nname: Demo report\ndescription: Report on the demo. Use when asked for a report.\nmetadata:\n  office/approval: allow\n---\nSteps.\n");
  write(join(office, "workflows/clash/skill/SKILL.md"), workflow("Clash."));

  write(join(office, "workflows/_shared/demo-ask/SKILL.md"), workflow("Shared report."));
  write(join(office, "workflows/demo-ask/README.md"), "For people only.");

  write(join(office, "workflows/demo-allow/config.json"), '{"value":7}');
  write(join(office, "workflows/demo-allow/tools/measure.ts"), `
    import { Schema } from "${import.meta.resolve("effect")}"
    export default {
      description: "Read the configured value", input: Schema.Struct({}), output: Schema.Int,
      execute: (_, ctx) => ctx.config.value,
    }
  `);

  const plugin = await officePlugin<Host>("workflows", office, { workflows: {} });
  const transforms: Array<(editor: SkillEditor) => void> = [];
  const tools: Array<Tool.Info> = [];
  const evaluations: Array<(evaluation: PermissionEvaluation) => Effect.Effect<void>> = [];
  const hooks: Array<{ name: string; handler: ReturnType<typeof hookHandler> }> = [];
  const entries: Array<{ key: string; value: unknown }> = [];
  const location = Schema.decodeUnknownSync(Location.Info)({ directory: office, project: { id: "fixture", directory: office, canonical: office } });
  const registered = { dispose: Effect.void };
  const normal = Schema.decodeUnknownSync(Skill.Info)({ id: "clash", name: "clash", description: "A normal skill.", path: join(office, ".agents/skills/clash/SKILL.md"), content: "" });
  let reloads = 0;

  // The skill list as OpenCode builds it: the normal skill first, then the plugin's transform.
  const skills = () => {
    const added = new Map<string, Skill.Info>([["clash", normal]]);
    const editor: SkillEditor = { add: skill => { added.set(skill.id, skill); }, get: id => added.get(id), list: () => [...added.values()], update: () => {}, remove: () => {} };

    for (const transform of transforms) {

      transform(editor);
    }

    return added;
  };

  const close = await startPlugin(plugin, {
    skill: {
      transform: callback => Effect.sync(() => (transforms.push(callback), registered)),
      list: () => Effect.sync(() => ({ data: [...skills().values()], location })),
      reload: () => Effect.sync(() => { reloads += 1; }),
    },
    model: { list: () => Effect.die("unexpected model lookup") },
    event: { subscribe: () => Stream.empty },
    tool: { hook: () => Effect.succeed(registered), reload: () => Effect.void, transform: callback => Effect.sync(() => (callback(toolEditor(tool => { tools.push(tool); })), registered)) },
    permission: { hook: (name, callback) => Effect.sync(() => (expect(String(name)).toBe("evaluate"), evaluations.push(callback), registered)) },
    session: {
      create: () => Effect.die("unexpected session"), remove: () => Effect.void,
      prompt: () => Effect.die("unexpected prompt"), context: () => Effect.succeed([]),
      generate: () => Effect.die("unexpected generation"), wait: () => Effect.void,
      hook: (name, callback) => Effect.sync(() => (hooks.push({ name, handler: hookHandler(name, callback) }), registered)),
      instructions: { entry: { put: input => Effect.sync(() => { entries.push({ key: input.key, value: input.value }); }) } },
    },
  });

  try {
    const listed = skills();

    expect(listed.get("workflow/demo-ask")).toMatchObject({ autoinvoke: false, path: join(office, "workflows/_shared/demo-ask/SKILL.md"), content: "Steps.\n" });
    expect(listed.get("demo-ask")).toMatchObject({ autoinvoke: false, path: join(office, "workflows/demo-ask/skill/SKILL.md"), content: "Steps.\n" + afterTheRun(join(office, "workflows/demo-ask")) });
    expect(listed.get("demo-ask")?.content).toContain(`${join(office, "workflows/demo-ask/journal.md")}`);
    expect(listed.get("write-workflow")?.content).not.toContain("## After the run");
    expect(listed.get("demo-allow")).toMatchObject({ name: "Demo report", autoinvoke: false });
    expect(listed.get("write-workflow")?.autoinvoke).toBeUndefined();
    expect(listed.get("write-workflow")?.description).toContain("Use when");
    expect(listed.get("clash")).toBe(normal);

    const [search] = tools;
    const found = async (query?: string) => {
      const result = await Effect.runPromise(search.execute(query === undefined ? {} : { query }, caller));

      return Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, description: Schema.optionalKey(Schema.String) })))(result.output);
    };

    expect(search.name).toBe("workflow_search");
    expect(search.options?.codemode).toBe(false);
    expect(await found()).toEqual([
      { id: "demo-allow", name: "Demo report", description: "Report on the demo. Use when asked for a report." },
      { id: "demo-ask", name: "demo-ask", description: "Deploy the demo. Use when asked to deploy the demo." },
    ]);
    expect((await found("report")).map((match: { id: string }) => match.id)).toEqual(["demo-allow"]);
    expect(await found("nothing-like-it")).toEqual([]);

    const evaluate = async (id: string, effect: "allow" | "deny" = "allow", action = "skill") => {
      const evaluation: PermissionEvaluation = { sessionID: Schema.decodeSync(SessionID)("ses_test"), action, resources: [id], effect };

      await Effect.runPromise(evaluations[0](evaluation));

      return evaluation.effect;
    };

    expect(await evaluate("workflow/demo-ask")).toBe("ask");
    expect(await evaluate("demo-ask")).toBe("ask");
    expect(await evaluate("demo-ask", "deny")).toBe("deny");
    expect(await evaluate("demo-ask", "allow", "read")).toBe("allow");
    expect(await evaluate("demo-allow")).toBe("allow");
    expect(await evaluate("write-workflow")).toBe("allow");
    expect(await evaluate("clash")).toBe("allow");

    write(join(office, "workflows/later/skill/SKILL.md"), workflow("Added while running."));
    await settle(() => reloads > 0);
    expect(reloads).toBeGreaterThan(0);
    expect((await found("running")).map((match: { id: string }) => match.id)).toEqual(["later"]);
    expect(await evaluate("later")).toBe("ask");

    const measure = tools.find(tool => tool.name === "wf_demo_allow__measure");

    if (!measure) {
      throw new Error("missing workflow operation");
    }
    const visible = async (sessionID: typeof caller.sessionID, kind: "context" | "generate" | "compaction") => {
      const request: SessionContext = {
        sessionID, agent: caller.agent, model: Model.Ref.parse("provider/model"),
        messages: [], options: {}, system: [], tools: { [measure.name]: { description: "Measure", input: { type: "object" } } },
      };

      for (const { name, handler } of hooks) {
        if (name === kind) {
          await Effect.runPromise(handler({ context: request, generate: request, compaction: request }));
        }
      }
      return Object.keys(request.tools);
    };
    const prompt = async (attached: boolean) => {
      const event = promptEvent(caller.sessionID);

      if (attached) {
        event.prompt = { text: "", skills: [{ id: Skill.ID.make("demo-allow") }] };
      }
      for (const { name, handler } of hooks) {
        if (name === "prompt") {
          await Effect.runPromise(handler({ prompt: event }));
        }
      }
    };

    expect(await visible(caller.sessionID, "context")).toEqual([]);
    expect(await Effect.runPromise(Effect.flip(measure.execute({}, caller)))).toMatchObject({ message: "workflows: inactive workflow" });
    await prompt(true);
    expect(await visible(caller.sessionID, "context")).toEqual([measure.name]);
    expect(await visible(caller.sessionID, "generate")).toEqual([]);
    expect(await visible(caller.sessionID, "compaction")).toEqual([]);
    const other = Schema.decodeSync(SessionID)("ses_unrelated");

    expect(await visible(other, "context")).toEqual([]);
    expect(await Effect.runPromise(Effect.flip(measure.execute({}, { ...caller, sessionID: other })))).toMatchObject({ message: "workflows: inactive workflow" });
    expect(await Effect.runPromise(measure.execute({}, caller))).toMatchObject({ output: 7 });
    await prompt(false);
    expect(await visible(caller.sessionID, "context")).toEqual([]);
    expect(await Effect.runPromise(Effect.flip(measure.execute({}, caller)))).toMatchObject({ message: "workflows: inactive workflow" });
    expect(entries).toEqual([{ key: "workflows", value: text }]);
  } finally {
    await close();
  }
});