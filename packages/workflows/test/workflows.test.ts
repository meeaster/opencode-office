import { expect, test } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import { run } from "../../../test/support/effect.ts";
import definition from "../office.ts";
import { temporary, workflow, write } from "./workflows.fixture.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";

test("check warns about a workflow whose ID is another skill's, one without a description and an unknown approval, and passes good ones", async () => {
  const dir = temporary();

  write(join(dir, "workflows/demo-ask/skill/SKILL.md"), workflow("Ask. Use when asked."));
  write(join(dir, "workflows/demo-allow/skill/SKILL.md"), workflow("Allow. Use when asked.", "allow"));
  write(join(dir, "workflows/clash/skill/SKILL.md"), workflow("Clash."));
  write(join(dir, ".agents/skills/team/clash/SKILL.md"), workflow("A normal skill, grouped in a folder."));
  write(join(dir, "workflows/write-workflow/skill/SKILL.md"), workflow("Clashes with the package's skill."));
  write(join(dir, ".office/packages/workflows/skills/write-workflow/SKILL.md"), workflow("Write one."));
  write(join(dir, "workflows/bare/skill/SKILL.md"), workflow(undefined));
  write(join(dir, "workflows/odd/skill/SKILL.md"), workflow("Odd.", "maybe"));

  write(join(dir, "workflows/vague/skill/SKILL.md"), "---\ndescription: Vague. Use when asked.\nmetadata:\n  office/model: opus\n---\nSteps.\n");

  for (const id of ["demo-ask", "demo-allow", "clash", "write-workflow", "bare", "odd", "vague"]) {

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
    machine: fakeMachine(),
  }));

  expect(problems).toEqual([
    { level: "warning", message: "workflows/bare/skill/SKILL.md has no description, so workflow_search can match it only by its ID and name" },
    { level: "warning", message: `workflows/clash/skill/SKILL.md: the ID clash is also a skill in ${join(dir, ".agents/skills")}; the workflow is left out when OpenCode registers that skill first. Rename the workflow's folder` },
    { level: "warning", message: "workflows/missing/README.md is missing; explain the workflow in plain English" },
    { level: "warning", message: "workflows/odd/skill/SKILL.md: metadata.office/approval is \"maybe\", not ask or allow; loading it asks" },
    { level: "warning", message: "workflows/old/skill/SKILL.md is missing; put the workflow entrypoint here" },
    { level: "warning", message: "workflows/vague/skill/SKILL.md: metadata.office/model is \"opus\", not provider/model or provider/model#effort; a subagent run uses the session's model" },
    { level: "warning", message: `workflows/write-workflow/skill/SKILL.md: the ID write-workflow is also a skill in ${join(dir, ".office/packages/workflows/skills")}; the workflow is left out when OpenCode registers that skill first. Rename the workflow's folder` },
  ]);
});
