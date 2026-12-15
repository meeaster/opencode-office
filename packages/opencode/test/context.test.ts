// `office opencode context` as a user runs it: the probe's lifecycle against a recording `opencode`,
// a read-only session profile, JSON, explicit text inspection and argument checks.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Schema } from "effect";
import definition from "../office.ts";
import { context, contextFailure, contextInterrupted, decodeReport, firstTurnMessages, freshScenario, installFake, makeOffice, manySteps, measured, registries, requests, sentinel, sessionScenario } from "./context.fixture.ts";

const Tokens = Schema.Array(Schema.Struct({ tokens: Schema.Number }));
const UsageTotals = Schema.Struct({ data: Schema.Struct({ estimatedTotal: Schema.Number, prompt: Schema.Struct({ system: Tokens, tools: Tokens }) }) });

let root: string;
let office: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "office-opencode-context-"));
  office = join(root, "office");
  home = join(root, "home");
  makeOffice(office);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const entries = () => registries([["browser", "mcp.browse"]]);

const noWrites = (calls: ReadonlyArray<ReadonlyArray<string>>) => requests(calls).filter(request => request.method !== "GET");

const usageLine = "usage: office opencode context [--dir <folder>] [--model <provider/model[#variant]>] | --session <id>; [--package <id>] [--verbose] [--json] [--show system|tools|first-turn]";

/** The JSON report, after checking no body reached it. */
const report = (text: string) => {
  expect(text).not.toContain(sentinel);

  return decodeReport(text);
};

describe("fresh estimate", () => {
  test("probes the caller's folder with the default model, admits the prompt without resuming, and removes exactly the probe", async () => {
    const fake = installFake(home, freshScenario(office));
    const text = await context(office, home, entries(), []);
    const sent = requests(fake.calls());

    expect(fake.calls()[0]).toEqual(["service", "status"]);
    expect(sent.filter(request => request.method !== "GET")).toEqual([
      { method: "POST", path: "/api/session", body: { location: { directory: office }, model: { providerID: "opencode", id: "big-pickle" }, title: "office opencode context estimate" } },
      { method: "POST", path: "/api/session/ses_probe1/prompt", body: { text: "Context estimate. Do not reply.", resume: false } },
      { method: "DELETE", path: "/api/session/ses_probe1", body: undefined },
    ]);
    expect(sent.at(-1)).toEqual({ method: "GET", path: "/api/session/ses_probe1", body: undefined });
    expect(sent.some(request => /generate|wait|resume/.test(request.path))).toBe(false);
    expect(text.split("\n").slice(0, 2)).toEqual([`${office}   opencode/big-pickle   OpenCode 2.5.1`, expect.stringMatching(/^Initial context +~[\d,]+ tokens estimated · no model call$/)]);
    expect(text).toContain("Largest local contributors");
    expect(text).toContain("3 of 4 skills advertised · 1 of 11 Code Mode tool schemas shown");
    expect(text).not.toContain(sentinel);
  });

  test("resolves --dir against the caller's folder and sends --model with its variant", async () => {
    const fake = installFake(home, freshScenario(office));

    mkdirSync(join(office, "sub/deeper"), { recursive: true });
    await context(office, home, entries(), ["--dir", "deeper", "--model=openai/gpt-6#low"], join(office, "sub"));

    const created = requests(fake.calls()).find(request => request.method === "POST" && request.path === "/api/session");

    expect(created?.body).toEqual({ location: { directory: join(office, "sub/deeper") }, model: { providerID: "openai", id: "gpt-6", variant: "low" }, title: "office opencode context estimate" });
    expect(requests(fake.calls()).some(request => request.path.startsWith("/api/model/default"))).toBe(false);
  });

  test("removes the probe after a failed read, without echoing the answer", async () => {
    const fake = installFake(home, { ...freshScenario(office), after: null });
    const message = await contextFailure(office, home, entries(), []);

    expect(message).toBe("OpenCode answered HTTP 500 to GET /api/experimental/session/ses_probe1/context/usage (UnknownError)");
    expect(noWrites(fake.calls()).map(request => `${request.method} ${request.path}`)).toEqual(["POST /api/session", "POST /api/session/ses_probe1/prompt", "DELETE /api/session/ses_probe1"]);
  });

  test("removes the probe when interrupted while reading", async () => {
    const fake = installFake(home, { ...freshScenario(office), hang: true });

    await contextInterrupted(office, home, entries());
    expect(noWrites(fake.calls()).map(request => `${request.method} ${request.path}`)).toEqual(["POST /api/session", "POST /api/session/ses_probe1/prompt", "DELETE /api/session/ses_probe1"]);
  });

  test("fails on model activity and still removes the probe", async () => {
    const scenario = freshScenario(office);

    scenario.routes["GET /api/session/ses_probe1/message"] = { status: 200, body: { data: [{ type: "assistant", text: sentinel }] } };
    const fake = installFake(home, scenario);

    expect(await contextFailure(office, home, entries(), [])).toBe("the probe session ses_probe1 shows model activity; its numbers are not an estimate");
    expect(noWrites(fake.calls()).at(-1)).toEqual({ method: "DELETE", path: "/api/session/ses_probe1", body: undefined });
  });

  test("names the probe it could not remove", async () => {
    installFake(home, { ...freshScenario(office), sticky: true });

    expect(await contextFailure(office, home, entries(), [])).toBe("could not remove the probe session ses_probe1 (it is still there); remove it with: opencode api DELETE /api/session/ses_probe1");
  });

  test("filters to one package, with MCP guidance owned apart from the server's name", async () => {
    installFake(home, freshScenario(office));
    const text = await context(office, home, entries(), ["--package", "executor"]);

    expect(text).toContain("Plugin: executor (active)");
    expect(text).toMatch(/MCP instructions +office-executor +inferred: only executor's plugin names the server/);
    expect(text).toMatch(/catalog line +office-executor/);
    expect(text).not.toMatch(/shown schemas +office-executor/);
    expect(text).toMatch(/skill advertisement +executor +confirmed: file in \.office\/runtime\/plugins\/executor/);
    expect(text).toMatch(/instruction entry +executor +inferred: key matches executor's plugin ID/);
    expect(text).toContain("Skills: 2 registered, 1 advertised");
    expect(text).toContain("MCP office-executor: connected, 0 of 6 tool schemas shown");
    expect(text).not.toContain(sentinel);

    expect(await context(office, home, entries(), ["--package", "knowledge"])).toContain("No observed contribution");
  });

  test("verbose output shows hook sizes, inventory and provenance without prompt text", async () => {
    installFake(home, freshScenario(office));
    const text = await context(office, home, entries(), ["--verbose"]);

    expect(text).toContain("before prompt hooks:");
    expect(text).toMatch(/hooks changed api\/executor by \+\d+ characters/);
    expect(text).toMatch(/MCP browse +failed +1 of 3 schemas shown +browser \(confirmed\)/);
    expect(text).toContain("probe ses_probe1 created with resume false and removed");
    expect(text).not.toContain(sentinel);
  });

  test("JSON agrees with the text, numbers its counts and keeps IDs through a package filter", async () => {
    installFake(home, freshScenario(office));
    const whole = report(await context(office, home, entries(), ["--json"]));
    const text = await context(office, home, entries(), []);
    const executor = report(await context(office, home, entries(), ["--json", "--package", "executor"]));
    const items = [...whole.contributions.system, ...whole.contributions.tools];
    const ids = new Set(items.map(item => item.id));

    expect(text).toContain(`Initial context     ~${whole.estimate.total.toLocaleString("en-US")} tokens estimated`);
    expect(items.reduce((sum, item) => sum + (item.estimatedTokens ?? 0), 0)).toBe(whole.estimate.total);
    expect(whole.estimate.lifecycle.reduce((sum, item) => sum + item.tokens, 0)).toBe(whole.estimate.total);
    expect(whole.contributions.system.map(item => item.order)).toEqual(whole.contributions.system.map((_, index) => index));
    expect(ids.size).toBe(items.length);
    expect(whole.measurements).toBeUndefined();
    expect(whole.inventory.codeMode).toEqual({ tools: 11, shown: 1 });
    expect(executor.package).toEqual({ id: "executor", observed: true });
    expect(executor.contributions.system.every(item => item.owner === "executor" && ids.has(item.id))).toBe(true);
  });

  test("--show system for a package prints only its spans, in order", async () => {
    installFake(home, freshScenario(office));
    const text = await context(office, home, entries(), ["--show", "system", "--package", "executor"]);
    const ids = report(await context(office, home, entries(), ["--json", "--package", "executor"])).contributions.system.map(item => item.id);

    expect(text).toContain(`${sentinel}-EXECUTOR`);
    expect(text).toContain(`${sentinel}-ADVERT-executor`);
    expect(text).toContain(`${sentinel}-ENTRY`);
    expect(text.indexOf(`${sentinel}-EXECUTOR`)).toBeLessThan(text.indexOf(`${sentinel}-ADVERT-executor`));
    for (const other of ["BROWSE", "HARNESS", "ADVERT-lonely", "CONFIG", "FRAMING", "TOOL", "INSTALLED-BODY"]) {
      expect(text).not.toContain(`${sentinel}-${other}`);
    }
    expect(ids.every(id => text.includes(`── ${id}  `))).toBe(true);
  });

  test("--show tools --json gives each exposed definition's text and nothing of the hidden catalog", async () => {
    installFake(home, freshScenario(office));
    const shown = decodeReport(await context(office, home, entries(), ["--show", "tools", "--json"]));

    expect(shown.shown?.section).toBe("tools");
    expect(shown.shown?.items.map(item => item.text?.slice(0, 12))).toEqual(["Read a file.", "Mystery tool"]);
    expect(JSON.stringify(shown.contributions)).not.toContain(sentinel);
  });
});

describe("arguments and failures before any request", () => {
  test.each([
    [["--dir", "a", "--dir", "b"], "--dir is given twice"],
    [["--json", "--json"], "--json is given twice"],
    [["--session", "ses_abc", "--model", "a/b"], "--session reads the session's own folder and model; leave out --dir and --model"],
    [["--model", "gpt"], `--model "gpt" is not a model such as openai/gpt-6-luna#low`],
    [["--session", "nope"], `--session "nope" is not a session ID such as ses_…`],
    [["--show", "prompt"], `--show "prompt" is not system, tools or first-turn`],
    [["--show", "first-turn"], "--show first-turn reads a session's stored first turn; pass --session <id>"],
    [["--measure"], `unknown argument "--measure"`],
    [["--package"], "--package needs a value"],
  ])("%j", async (args, reason) => {
    const fake = installFake(home, freshScenario(office));

    expect(await contextFailure(office, home, entries(), args)).toBe(`${reason}; ${usageLine}`);
    expect(fake.calls()).toEqual([]);
  });

  test("an unrecognized package, a missing folder and a stopped server stop before any API request", async () => {
    const fake = installFake(home, { ...freshScenario(office), server: "stopped" });

    expect(await contextFailure(office, home, entries(), ["--package", "nonesuch"])).toBe("nonesuch is not a package of this office");
    expect(await contextFailure(office, home, entries(), ["--dir", "missing"])).toBe(`${join(office, "missing")} is not a folder`);
    expect(await contextFailure(office, home, entries(), [])).toBe("no OpenCode server is running for this user; start the office's server with office up");
    expect(fake.calls()).toEqual([["service", "status"]]);
  });

  test("the package declares the command, and its help points to the other two", () => {
    const declared = definition.commands?.["opencode context"];

    expect(`usage: office opencode context ${declared?.usage}`).toBe(usageLine);
    expect(declared?.summary).toContain("office opencode inspect");
    expect(declared?.summary).toContain("office opencode context probe --model");
  });
});

const synthetic = (count: number, from = 0) => Array.from({ length: count }, (_, index) => ({ id: `msg_s${from + index}`, type: "synthetic", text: `note ${sentinel}-NOTE`, description: "note" }));

describe("existing session", () => {
  test("reads measured steps, the active period, cache totals and history without writing", async () => {
    const fake = installFake(home, sessionScenario(office, measured, [{ key: "executor", value: `apps. ${sentinel}-ENTRY Executor` }, { key: "office config", value: `Old guidance. ${sentinel}-OLD` }, { key: "retired", value: sentinel }]));
    const text = await context(office, home, entries(), ["--session", "ses_old1", "--verbose"]);

    expect(noWrites(fake.calls())).toEqual([]);
    expect(text).toContain("Latest prompt       42,310 of 160,000 (26%) · compacts at 136,000");
    expect(text).toContain("Steps               3 in the active period after 1 compaction · first 9,120 · last 42,310");
    expect(text).toContain("cumulative prompt 40,000 (throughput, not occupancy) · uncached 4,000 · cache read 36,000 (90%)");
    expect(text).toContain("Growth +33,190 from the first step to the last");
    expect(text).toMatch(/ {2}files +\+22,310\n {2}shell +\+10,880/);
    expect(text).toMatch(/listing ~\d+ in the initial context · bodies loaded into history ~1,000/);
    expect(text).toContain("drift: stored entry retired is not in the prompt OpenCode builds now");
    expect(text).toContain("drift: stored entry office config (");
    expect(text).not.toContain("drift: stored entry executor");
    expect(text).toContain("drift: entry stray is in the prompt but not stored in the session");
    expect(text).toContain("first turn: available");
    expect(text).not.toContain(sentinel);
  });

  test("JSON keeps measurements apart from estimates and lists the first turn without bodies", async () => {
    const fake = installFake(home, sessionScenario(office, measured, []));
    const json = report(await context(office, home, entries(), ["--session", "ses_old1", "--json"]));

    expect(noWrites(fake.calls())).toEqual([]);
    expect(json.measurements).toMatchObject({ available: true, latestPrompt: 42_310, compactions: 1, period: "active period after compaction", provider: { cumulativePrompt: 40_000, readShare: 0.9 } });
    expect(json.estimate.history).toEqual([{ category: "shell", tokens: 9000 }, { category: "skills", tokens: 1000 }]);
    expect(json.contributions.firstTurn.contributions.map(item => item.kind)).toEqual(["skill attachment", "submitted text", "attachment", "synthetic addition"]);
    expect(json.contributions.system.every(item => item.section === "system")).toBe(true);
  });

  test("--show first-turn keeps OpenCode's order, labels additions and links the skill without charging it", async () => {
    installFake(home, sessionScenario(office, {}, []));
    const text = await context(office, home, entries(), ["--session", "ses_old1", "--show", "first-turn"]);
    const json = report(await context(office, home, entries(), ["--session", "ses_old1", "--json"]));
    const [attached, typed, image, synthetic] = json.contributions.firstTurn.contributions;
    const advert = json.contributions.system.find(item => item.kind === "skill advertisement" && item.name === "executor");
    const positions = [`${sentinel}-ATTACHED`, `${sentinel}-TYPED`, "[text unavailable]", `${sentinel}-SYNTHETIC`].map(part => text.indexOf(part));

    expect(positions.every(position => position > 0)).toBe(true);
    expect(positions).toEqual(positions.toSorted((a, b) => a - b));
    expect(text).not.toContain(`${sentinel}-BYTES`);
    expect(text).not.toContain(`${sentinel}-REPLY`);
    expect(text).not.toContain(`${sentinel}-LATER`);
    expect(text).not.toContain(`${sentinel}-INSTALLED-BODY`);
    expect(attached).toMatchObject({ owner: "executor", origin: "stored", related: [advert?.id], estimatedTokens: 9 });
    expect(advert?.related).toEqual([attached.id]);
    expect(typed.owner).toBe("you");
    expect(image).toMatchObject({ text: "unavailable", estimatedTokens: 300 });
    expect(synthetic).toMatchObject({ owner: "unknown", confidence: "unknown" });
    expect(json.estimate.total).toBe(report(await context(office, home, entries(), ["--session", "ses_old1", "--json"])).estimate.total);
    expect(json.estimate.history ?? []).toEqual([]);
  });

  test("a package filter omits the user's own text from the first turn", async () => {
    installFake(home, sessionScenario(office, {}, []));
    const text = await context(office, home, entries(), ["--session", "ses_old1", "--show", "first-turn", "--package", "executor"]);

    expect(text).toContain(`${sentinel}-ATTACHED`);
    expect(text).not.toContain(`${sentinel}-TYPED`);
    expect(text).not.toContain(`${sentinel}-SYNTHETIC`);
  });

  test("says the first turn is unavailable after compaction rather than showing a later message", async () => {
    installFake(home, sessionScenario(office, {}, [], [{ id: "msg_c1", type: "compaction", status: "completed", reason: "auto", summary: `${sentinel}-SUMMARY` }, ...firstTurnMessages.slice(1)]));
    const text = await context(office, home, entries(), ["--session", "ses_old1", "--show", "first-turn"]);

    expect(text).toContain("First turn unavailable: the original first turn is not in stored history: it starts with a compaction");
    expect(text).not.toContain(sentinel);
  });

  test("takes history from bucket totals, not the truncated item lists, and keeps the initial estimate to its sections", async () => {
    const scenario = sessionScenario(office, measured, []);
    const usage = Schema.decodeUnknownSync(UsageTotals)(scenario.routes["GET /api/experimental/session/ses_old1/context/usage"].body);
    const sections = [...usage.data.prompt.system, ...usage.data.prompt.tools].reduce((sum, part) => sum + part.tokens, 0);

    installFake(home, scenario);
    const json = report(await context(office, home, entries(), ["--session", "ses_old1", "--json"]));
    const unassigned = json.contributions.system.filter(item => item.kind === "unassigned").reduce((sum, item) => sum + (item.estimatedTokens ?? 0), 0);

    expect(json.estimate.history).toEqual([{ category: "shell", tokens: 9000 }, { category: "skills", tokens: 1000 }]);
    expect(json.estimate.total + 10_000).toBe(usage.data.estimatedTotal);
    expect(unassigned).toBe(3);
    expect(json.estimate.total).toBe(sections + 3);
  });

  test("never presents OpenCode's last 200 steps as the whole session", async () => {
    installFake(home, sessionScenario(office, { ...measured, compactionCount: 0, steps: manySteps(200) }, []));
    const text = await context(office, home, entries(), ["--session", "ses_old1"]);
    const json = report(await context(office, home, entries(), ["--session", "ses_old1", "--json"]));

    expect(text).toContain("Steps               last 200 reported (OpenCode reports at most 200; earlier steps of the whole session are omitted) · first reported 50,000 · last 69,900");
    expect(text).toContain("Growth +19,900 from the first reported step to the last");
    expect(text).toContain("Provider totals     whole session, all steps:");
    expect(text).not.toContain("200 in the whole session");
    expect(json.measurements).toMatchObject({ steps: { count: 200, truncated: true }, growth: { from: "first reported step" } });

    installFake(home, sessionScenario(office, { ...measured, steps: manySteps(199) }, []));
    expect(report(await context(office, home, entries(), ["--session", "ses_old1", "--json"])).measurements).toMatchObject({ steps: { truncated: false }, growth: { from: "first step" } });
  });

  const user = firstTurnMessages[1];
  const reply = firstTurnMessages[3];

  test.each([
    ["a turn across pages", [user, ...synthetic(59), reply], "available", 62],
    ["a turn past 200 messages", [user, ...synthetic(249), reply], "partial", 202],
    ["a user message past 200 messages", [...synthetic(220), user, reply], "unavailable", 0],
  ] as const)("reads stored messages page by page and labels %s", async (_, messages, state, count) => {
    installFake(home, sessionScenario(office, {}, [], [...messages]));
    const json = report(await context(office, home, entries(), ["--session", "ses_old1", "--json"]));

    expect(json.contributions.firstTurn.state).toBe(state);
    expect(json.contributions.firstTurn.contributions).toHaveLength(count);
    expect(json.contributions.firstTurn.reason ?? "").toContain(state === "available" ? "" : "first 200 stored messages read");
  });

  test("has no measured value without steps", async () => {
    const fake = installFake(home, sessionScenario(office, {}, []));
    const text = await context(office, home, entries(), ["--session", "ses_old1", "--package", "executor"]);

    expect(text).toContain("No measured steps: provider counts are unavailable.");
    expect(text).toContain("Provider counts above are not scoped to this package.");
    expect(noWrites(fake.calls())).toEqual([]);
  });

  test("names a missing session", async () => {
    const fake = installFake(home, { routes: {} });

    expect(await contextFailure(office, home, entries(), ["--session", "ses_gone"])).toBe("OpenCode answered HTTP 404 to GET /api/session/ses_gone");
    expect(noWrites(fake.calls())).toEqual([]);
  });
});
