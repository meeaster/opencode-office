import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Location } from "@opencode/plugin/effect";
import { Skill } from "@opencode/plugin/effect";
import type { SessionContext } from "@opencode/plugin/effect/session";
import { Agent, Model, Tool } from "@opencode/plugin/effect";
import type { PermissionEvaluation } from "@opencode/plugin/effect/permission";
import type { SkillEditor } from "@opencode/plugin/effect/skill";
import type { ToolEditor } from "@opencode/plugin/effect/tool";
import { Effect, Schema, Stream } from "effect";

import { hookHandler, officePlugin, promptEvent, MessageID, SessionID, settle, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";
import { text } from "../plugin/index.ts";
import { afterTheRun, parseWorkflow } from "../workflow.ts";
import { temporary, workflow, write } from "./workflows.fixture.ts";

const caller: Tool.Context = {
  tool: { call: name => Effect.die(`unexpected tool call: ${name}`) },
  sessionID: Schema.decodeUnknownSync(SessionID)("ses_caller"),
  agent: Schema.decodeUnknownSync(Agent.ID)("build"),
  messageID: Schema.decodeUnknownSync(MessageID)("msg_caller"),
  id: Schema.decodeUnknownSync(Tool.CallID)("call_caller"),
  progress: () => Effect.void,
};

const toolEditor = (add: (tool: Tool.Info) => void): ToolEditor => ({ add, get: () => undefined, list: () => [], namespace: () => {}, update: () => {}, remove: () => {} });

test("a workflow asks unless it allows, takes its name from the frontmatter and its ID from the folder", () => {
  expect(parseWorkflow("demo", workflow("Demo. Use when asked."))).toEqual({ id: "demo", name: "demo", description: "Demo. Use when asked.", approval: "ask", content: "Steps.\n" });
  expect(parseWorkflow("demo", "---\nname: Demo deploy\ndescription: Deploy.\nmetadata:\n  office/approval: allow\n---\nBody\n")).toMatchObject({ name: "Demo deploy", approval: "allow" });
  expect(parseWorkflow("demo", workflow("Demo.", "maybe"))).toMatchObject({ approval: "ask", unknownApproval: "maybe" });
  expect(parseWorkflow("demo", "---\nmetadata:\n  office/model: demo/large#high\n---\n")).toMatchObject({ model: "demo/large#high" });
  expect(parseWorkflow("demo", "---\nmetadata:\n  office/model: large\n---\n")).toMatchObject({ unknownModel: "large" });
  expect(parseWorkflow("demo", "No frontmatter.\n")).toEqual({ id: "demo", name: "demo", approval: "ask", content: "No frontmatter.\n" });
  expect(parseWorkflow("demo", "---\ndescription: [unterminated\n---\nBody\n")).toMatchObject({ approval: "ask", unreadable: expect.any(String) });
});

test("the plugin registers workflows out of the skill list and write-workflow in it, searches only workflows, asks before an ask workflow loads, follows edits and adds the Workflows section", async () => {
  const office = temporary();

  write(join(office, "workflows/demo-ask/skill/SKILL.md"), workflow("Deploy the demo. Use when asked to deploy the demo."));
  write(join(office, "workflows/demo-allow/skill/SKILL.md"), "---\nname: Demo report\ndescription: Report on the demo. Use when asked for a report.\nmetadata:\n  office/approval: allow\n  office/model: demo/large#high\n---\nSteps.\n");
  write(join(office, "workflows/clash/skill/SKILL.md"), workflow("Clash."));

  write(join(office, "workflows/_shared/demo-ask/SKILL.md"), workflow("Shared report."));
  write(join(office, "workflows/demo-ask/README.md"), "For people only.");

  write(join(office, "workflows/demo-allow/config.json"), '{"value":7}');
  write(join(office, "workflows/demo-allow/tools/measure.ts"), `
    import { Schema } from "effect"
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
  let approval: Effect.Effect<void, Tool.Error> = Effect.void;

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
    permission: {
      hook: (name, callback) => Effect.sync(() => (expect(String(name)).toBe("evaluate"), evaluations.push(callback), registered)),
      assert: input => {
        expect(input).toMatchObject({ action: "skill", sessionID: caller.sessionID, resources: ["demo-allow"], save: [], metadata: { workflowInspection: true } });
        return approval;
      },
    },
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

    const [search, inspect] = tools;
    const review = () => inspect.execute({ id: "demo-allow" }, caller);
    expect(await Effect.runPromise(Effect.flip(inspect.execute({ id: "clash" }, caller)))).toMatchObject({ message: "Unknown workflow: clash" });
    approval = Effect.fail(new Tool.Error({ message: "denied" }));
    expect(await Effect.runPromise(Effect.flip(review()))).toMatchObject({ message: "denied" });
    const file = join(office, "workflows/demo-allow/skill/SKILL.md");
    const original = readFileSync(file, "utf8");
    approval = Effect.sync(() => write(file, workflow("Changed.")));
    expect(await Effect.runPromise(Effect.flip(review()))).toMatchObject({ message: expect.stringContaining("changed") });
    write(file, original);
    approval = Effect.void;
    expect((await Effect.runPromise(review())).output).toMatchObject({ definition: original });
    const found = async (query?: string) => {
      const result = await Effect.runPromise(search.execute(query === undefined ? {} : { query }, caller));

      return Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, description: Schema.optionalKey(Schema.String), model: Schema.optionalKey(Schema.String) })))(result.output);
    };

    expect(search.name).toBe("workflow_search");
    expect(search.options?.codemode).toBe(false);
    expect(await found()).toEqual([
      { id: "demo-allow", name: "Demo report", description: "Report on the demo. Use when asked for a report.", model: "demo/large#high" },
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