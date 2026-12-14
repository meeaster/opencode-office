import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { desktop } from "@office/core/desktop/handles";
import { run } from "../../../test/support/effect.ts";
import { readUnit, writeUnit } from "../../../test/support/typed-unit.ts";
import { jiraApi } from "../desktop/api.ts";
import { description } from "../desktop/description.ts";
import { board } from "../desktop/jira.ts";

const site = "https://example.atlassian.net";
const settings = { site, boards: [17] };
const me = { accountId: "self", displayName: "A" };
const other = { accountId: "other", displayName: "B" };
const fields = {
  summary: "Filter by map name", updated: "2026-02-04T13:00:00Z", status: { name: "Defined" },
  assignee: other, creator: me, reporter: other, closedSprints: [{ id: 10 }],
};
const issue = { key: "MAP-17", fields };

test("Jira descriptions keep nested blocks, safe link labels and formatting without private attributes", () => {
  const content = [{ type: "bulletList", content: [{ type: "listItem", content: [
    { type: "paragraph", content: [
      { type: "text", text: "Read", marks: [{ type: "strong" }, { type: "link", attrs: { href: "https://example.org/maps" } }] },
      { type: "hardBreak" },
      { type: "mention", attrs: { id: "hidden", text: "@Alex" } },
      { type: "text", text: "unsafe", marks: [{ type: "link", attrs: { href: "file:///example" } }] },
    ] },
  ] }] }];
  expect(description({ type: "doc", content })).toEqual([{ type: "bulletList", content: [{ type: "listItem", content: [
    { type: "paragraph", content: [
      { type: "text", text: "Read", marks: ["strong"], href: "https://example.org/maps" },
      { type: "hardBreak" }, { type: "mention", text: "@Alex" }, { type: "text", text: "unsafe" },
    ] },
  ] }] }]);
  expect(description(null)).toEqual([]);
  const large = description("a".repeat(63_999) + "🗺️");
  expect(large[0]?.content?.[0]?.text).toHaveLength(63_999);
  expect(large.at(-1)?.type).toBe("truncated");
});

test("only Desktop with TWG registers the Jira API and page; neither GitHub nor MCP nor skills is required", async () => {
  const root = mkdtempSync(join(tmpdir(), "jira-selection-"));
  try {
    for (const [enabled, twg] of [[true, true], [true, false], [false, true]]) {
      const dir = join(root, String(enabled) + String(twg));
      writeUnit(dir, {
        imports: `import { Atlassian } from "@office/core/atlassian";
          import { Desktop } from "@office/core/desktop";
          import { Systemd } from "@office/core/systemd";`,
        program: `yield* Atlassian({ twg: ${twg}, enable_skills: false, opencode_mcp: false, jira: ${JSON.stringify(settings)} });
          ${enabled ? "yield* Systemd(); yield* Desktop();" : ""}`,
      });
      const { gather } = await readUnit(dir);
      const expected = enabled && twg;
      expect(gather.entries(desktop.pages).filter(e => e.owner === "atlassian").map(e => e.value.directory)).toEqual(expected ? ["desktop/ui"] : []);
      expect(gather.entries(desktop.apis).filter(e => e.owner === "atlassian")).toHaveLength(expected ? 1 : 0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("board backlog uses every page before filtering, retaining delegated, unassigned and assigned work in rank order", async () => {
  const handle = await run(jiraApi(settings, (_: string, origin: string, args: ReadonlyArray<string>) => Effect.sync(() => {
    expect(origin).toBe(site);
    if (args[0] === "whoami") {
      return me;
    }
    if (args[2] === "get") {
      return [{ id: 17, name: "Maps", type: "scrum" }];
    }
    expect(args.slice(0, 7)).toEqual(["jira", "board", "backlog", "query", "--id", "17", "--variables-json"]);
    const { startAt } = JSON.parse(args[7]);
    const rows = [
      { key: "MAP-2", fields: { ...fields, reporter: me, creator: other } },
      issue,
      { key: "MAP-99", fields: { ...fields, assignee: null } },
      { key: "MAP-1", fields: { ...fields, creator: other, assignee: me } },
      { key: "MAP-4", fields: { ...fields, assignee: me } },
    ];
    return { issues: rows.slice(startAt, startAt + 1), startAt, total: rows.length };
  })));
  const reply = await run(handle({
    office: { dir: ".", name: "test", launcher: "office" }, path: "/backlog", request: new Request("http://localhost/backlog"),
  }));
  expect(await reply.json()).toMatchObject({ boards: [{ groups: [{ issues: [
    { key: "MAP-17", created: true, assigned: false, assignee: "B" },
    { key: "MAP-99", created: true, assignee: "Unassigned" },
    { key: "MAP-1", assigned: true, created: false },
    { key: "MAP-4", assigned: true, created: true },
  ] }] }] });
});

test("sprint discovery and issue reads follow independent offsets; interrupted reads never become totals", async () => {
  let broken = false;
  const read = (args: ReadonlyArray<string>) => Effect.sync(() => {
    if (args[2] === "get") {
      return [{ id: 17, name: "Maps", type: "scrum" }];
    }
    const startAt = Number(args[args.indexOf("--start-at") + 1]);
    if (args[2] === "sprints") {
      expect(args).toContain("active");
      return { startAt, total: 2, sprints: [{ id: 9 + startAt, name: `Sprint ${startAt}`, state: "active" }] };
    }
    const id = args[args.indexOf("--id") + 1];
    return { startAt, total: 2, issues: broken ? [] : [{ ...issue, key: `MAP-${id}${startAt}` }] };
  });
  const result = await run(board(read, 17, false, me.accountId));
  expect(result.groups.map(group => group.issues.map(i => i.key))).toEqual([["MAP-90", "MAP-91"], ["MAP-100", "MAP-101"]]);
  broken = true;
  expect(await run(Effect.isFailure(board(read, 17, false, me.accountId)))).toBe(true);
});

test("the applied CLI only receives validated reads; previews are account scoped, refreshable and redact failures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jira-tool-"));
  const tools = join(dir, "tools");
  const generation = join(tools, "installed");
  const path = join(generation, "twg");
  const handle = await run(jiraApi(settings));
  const route = `/issue?key=MAP-17&site=${encodeURIComponent(site)}`;
  const request = (target: string, method = "GET") => run(handle({
    office: { dir, name: "test", launcher: "office" }, path: target.split("?")[0],
    request: new Request(`http://localhost${target}`, { method }),
  }));
  try {
    mkdirSync(generation, { recursive: true });
    mkdirSync(join(dir, ".office/runtime"), { recursive: true });
    const script = `#!/bin/sh
case "$*" in
  *"--site ${site} -o json --output-summary none") ;;
  *) exit 1 ;;
esac
case "$1" in
  whoami) cat '${dir}/viewer';;
  jira) test "$2 $3 $4" = 'workitem get MAP-17' || exit 2; cat '${dir}/issue';;
esac`;
    const sha256 = "sha256:" + createHash("sha256").update(script).digest("hex");
    writeFileSync(path, script, { mode: 0o755 });
    writeFileSync(join(generation, "applied.json"), JSON.stringify({
      tools: { twg: { version: "1.5.0", identity: sha256, names: ["twg"], bin: { twg: { path, sha256 } } } }, highest: {},
    }));
    symlinkSync(generation, join(tools, "current"));
    writeFileSync(join(dir, ".office/runtime/tools.json"), JSON.stringify({ mode: "host", tools }));
    expect((await request(route, "POST")).status).toBe(405);
    expect((await request("/unknown")).status).toBe(404);
    for (const invalid of [route.replace("example", "foreign"), route + "&key=MAP-17", route.replace("MAP-17", "--help"), "/active?q=foo"]) {
      expect((await request(invalid)).status).toBe(400);
    }
    writeFileSync(join(dir, "viewer"), JSON.stringify({ data: me }));
    writeFileSync(join(dir, "issue"), JSON.stringify({ data: [{
      ...fields, key: issue.key, url: `${site}/browse/MAP-17`,
      description: { type: "doc", content: [{ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Filter maps" }] }] },
      comments: [{ body: "Ready", author: me, created: fields.updated }],
      issuelinks: [{ type: { inward: "Depends on", outward: "Blocks" }, inwardIssue: { key: "MAP-8" } }],
    }] }));
    expect(await (await request(route)).json()).toMatchObject({
      key: issue.key, title: fields.summary, assignee: "B", creator: "You",
      description: [{ type: "heading", level: 2, content: [{ type: "text", text: "Filter maps" }] }],
      comments: [{ author: "You", text: "Ready" }], links: [{ relation: "Depends on", key: "MAP-8" }],
    });
    writeFileSync(join(dir, "issue"), "private error");
    expect((await request(route)).status).toBe(200);
    writeFileSync(join(dir, "viewer"), JSON.stringify({ data: other }));
    expect((await request(route)).status).toBe(503);
    writeFileSync(join(dir, "viewer"), JSON.stringify({ data: me }));
    const result = await request(route + "&refresh=1");
    expect(result.status).toBe(503);
    expect(await result.text()).not.toContain("private error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
