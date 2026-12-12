import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../../test/support/effect.ts";
import { handle } from "../desktop.ts";
import { save } from "../plugin/store.ts";
import { execution } from "../plugin/tracker.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "workflow office-"));
  const workflow = join(dir, "workflows/release");

  mkdirSync(join(workflow, "skill"), { recursive: true });
  writeFileSync(join(workflow, "skill/SKILL.md"), "---\nname: Release\nmetadata:\n  office/approval: bogus\n---\nprivate instructions");
  return {
    dir, workflow,
    get: (path: string) => run(handle({
      office: { dir, name: "demo", launcher: "office" }, path: path.split("?")[0], request: new Request("http://fixture/api/workflows" + path),
    })),
    [Symbol.dispose]() { rmSync(dir, { recursive: true, force: true }); },
  };
}

test("Desktop discovers only local workflows, hides skill bodies and refuses links and path escapes", async () => {
  using office = fixture();
  const { dir, workflow, get } = office;

  writeFileSync(join(dir, "secret"), "private");
  symlinkSync(join(dir, "secret"), join(workflow, "journal.md"));
  symlinkSync(workflow, join(dir, "workflows/alias"));
  mkdirSync(join(dir, "workflows/_shared/skill"), { recursive: true });
  writeFileSync(join(dir, "workflows/_shared/skill/SKILL.md"), "helper");
  writeFileSync(join(workflow, "README.md"), "How to release");
  writeFileSync(join(workflow, "config.json"), '{"models":{"review":"demo/small"},"nested":[{"apiKey":"private"}]}');
  expect(await (await get("/")).json()).toEqual({
    workflows: [{ id: "release", name: "Release", approval: "ask", description: null, latest: null }],
  });
  const detail = await (await get("/release")).text();

  expect(detail).not.toContain("private");
  expect(JSON.parse(detail)).toMatchObject({
    readme: "How to release", journal: null, config: { models: { review: "demo/small" }, nested: [{ apiKey: "[redacted]" }] }, runs: [],
  });
  for (const path of ["/..", "/%2e%2e", "/alias", "/_shared", "/release/runs/../../secret", "/release/sessions/%2f"]) {
    expect((await get(path)).status).toBe(404);
  }
  expect((await get("/release/launch")).status).toBe(404);
});

test("history reads atomic snapshots, newest first, with execution detail only on the run route", async () => {
  using office = fixture();
  const { workflow, get } = office;
  const root = execution("ses_release", 42);
  const record = {
    workflow: "release", runId: "new", root, executions: [root], requests: [], tools: [], compactions: [], gaps: new Set<string>(),
    revision: { workflowHash: null, configHash: null, gitCommit: null },
  };

  save(workflow, { ...record, runId: "old", root: execution("ses_old", 1) });
  save(workflow, record);
  writeFileSync(join(workflow, "journal.md"), "Started release");
  expect(await (await get("/")).json()).toMatchObject({ workflows: [{ latest: { runId: "new", status: "running" } }] });
  const detail = await (await get("/release")).text();

  expect(detail).not.toContain("executions");
  expect(JSON.parse(detail)).toMatchObject({ journal: "Started release", runs: [{ runId: "new" }, { runId: "old" }] });
  root.status = "completed";
  root.end = 75;
  save(workflow, record);
  expect(await (await get("/release/runs/new")).json()).toMatchObject({
    status: "completed", durationMs: 33, executions: [{ sessionId: "ses_release" }], requests: [], tools: [], summary: { requests: 0 },
  });
  expect((await get("/release/runs/missing")).status).toBe(404);

  const old = "1970-01-01T00-00-00.001Z_old.json";
  const latest = "1970-01-01T00-00-00.042Z_new.json";
  writeFileSync(join(workflow, "runs", old), "not valid JSON");
  expect((await get("/release")).status).toBe(500);
  const change = await (await get(`/release?file=${latest}&documents`)).json();
  expect(change).toMatchObject({ journal: "Started release", runs: [{ runId: "new", status: "completed" }] });
  expect(await (await get("/release?documents")).json()).not.toHaveProperty("runs");
  expect((await get("/release?file=../config.json")).status).toBe(404);
  rmSync(join(workflow, "runs", latest));
  expect(await (await get(`/release?file=${latest}`)).json()).toEqual({ runs: [] });
  expect(await (await get("/?id=another")).json()).toEqual({ workflows: [] });
  expect((await get("/")).status).toBe(500);
});
