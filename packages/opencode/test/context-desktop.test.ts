// Desktop's read-only context routes over a recorded transport: office isolation, identifier checks,
// no text outside an explicit detail, and the same numbers the CLI reports.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Queue, Schema } from "effect";
import { handler } from "../desktop.ts";
import { contextRoute } from "../desktop/server/context.ts";
import type { Get as FetchGet } from "../desktop/server/api.ts";
import { run } from "../../../test/support/effect.ts";
import { context, decodeDetail, decodeIndex, decodeJson, decodeReport, firstTurnMessages, installFake, makeOffice, manySteps, measured, registries, scenarioGet, sentinel, sessionScenario } from "./context.fixture.ts";

let root: string;
let office: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "office-opencode-context-desktop-"));
  office = join(root, "office");
  home = join(root, "home");
  makeOffice(office);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

// Everything but the server address, which only the CLI's own discovery reports.
const comparable = (text: string) => {
  const { provenance, ...rest } = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ kind: Schema.String, sessionID: Schema.String, directory: Schema.String, model: Schema.String, opencode: Schema.String, estimate: Schema.Json, measurements: Schema.Json, inventory: Schema.Json, instructions: Schema.Json, limitations: Schema.Json, provenance: Schema.Struct({ prompt: Schema.String, server: Schema.optionalKey(Schema.String) }) })))(text);

  return { ...rest, provenance: { prompt: provenance.prompt } };
};

const info = () => ({ dir: office, name: "studio", launcher: "office" });

async function route(path: string, scenario = sessionScenario(office, measured, [])) {
  const paths: Array<string> = [];
  const response = await run(contextRoute(info(), path, scenarioGet(scenario, paths)));
  const body = await response.text();

  return { status: response.status, body, json: decodeJson(body), paths, cache: response.headers.get("cache-control") };
}

describe("Desktop context routes", () => {
  test("answer only GET without a query, and report an unverified server as unavailable", async () => {
    const handle = handler(await run(Queue.sliding<FetchGet>(1)), () => Effect.succeed(undefined));
    const status = async (method: string, path: string) => (await run(handle({ office: info(), request: new Request(`http://localhost${path}`, { method }), path: new URL(`http://localhost${path}`).pathname }))).status;

    expect(await status("POST", "/context/sessions")).toBe(405);
    expect(await status("GET", "/context/sessions?all=1")).toBe(404);
    expect(await status("GET", "/context/sessions")).toBe(503);
  });

  test("list this office's root sessions with neutral labels and activity", async () => {
    const { status, json, body, cache } = await route("/context/sessions");

    expect(status).toBe(200);
    expect(cache).toBe("no-store");
    expect(json).toEqual({ sessions: [{ id: "ses_old1", label: ". · 2026-12-13 05:33", location: ".", model: "openai/gpt-6", active: true, updated: 1_797_140_000_000 }], limit: 50 });
    expect(body).not.toContain(sentinel);
  });

  test.each([
    ["a short session", "available", () => sessionScenario(office, measured, [])],
    ["truncated steps and a first turn past the read bound", "partial", () => sessionScenario(office, { ...measured, steps: manySteps(200) }, [], [firstTurnMessages[1], ...Array.from({ length: 249 }, (_, index) => ({ id: `msg_n${index}`, type: "synthetic", text: "note" }))])],
  ] as const)("summarize %s with the same numbers the CLI reports", async (_, state, make) => {
    const scenario = make();
    const { json, body, paths } = await route("/context/ses_old1", scenario);

    installFake(home, scenario);
    const cli = await context(office, home, registries([]), ["--session", "ses_old1", "--json"]);
    const desktop = comparable(body);

    expect(body).not.toContain(sentinel);
    expect(desktop).toEqual(comparable(cli));
    expect(body).not.toContain('"server"');
    expect(decodeReport(cli).contributions.firstTurn.state).toBe(state);
    expect(json).toMatchObject({ firstTurn: { state } });
    expect(paths.every(path => !/prompt|generate|wait/.test(path))).toBe(true);
  });

  test("index contributions by section without text, and return one contribution's own text on request", async () => {
    const index = await route("/context/ses_old1/sections");
    const sections = decodeIndex(index.body);
    const advert = sections.system.find(item => item.kind === "skill advertisement" && item.name === "executor");
    const [attached] = sections.firstTurn.contributions;

    expect(index.body).not.toContain(sentinel);
    expect(Object.keys(sections)).toEqual(["sessionID", "system", "firstTurn", "tools"]);
    expect(advert?.related).toEqual([attached.id]);

    const detail = await route(`/context/ses_old1/sections/${advert?.id}`);
    const found = decodeDetail(detail.body);

    expect(found).toMatchObject({ availability: "available", contribution: { id: advert?.id } });
    expect(found.text).toContain(`${sentinel}-ADVERT-executor`);
    for (const sibling of ["ADVERT-lonely", "HARNESS", "TYPED", "ATTACHED", "INSTALLED-BODY"]) {
      expect(detail.body).not.toContain(`${sentinel}-${sibling}`);
    }

    const image = sections.firstTurn.contributions.find(item => item.kind === "attachment");

    expect((await route(`/context/ses_old1/sections/${image?.id}`)).json).toMatchObject({ availability: "unavailable", text: null });
  });

  test("tell invalid, missing, changed and foreign identifiers apart", async () => {
    const first = decodeIndex((await route("/context/ses_old1/sections")).body).system[0].id;

    expect((await route("/context/ses_bad!")).status).toBe(400);
    expect((await route("/context/ses_old1/sections/..%2Fx")).status).toBe(400);
    expect((await route("/context/ses_foreign")).json).toEqual({ error: "No such session in this office" });
    expect((await route("/context/ses_gone")).status).toBe(404);
    expect((await route("/context/ses_old1/sections/s99.0-0123456789")).json).toEqual({ error: "No such contribution" });
    expect((await route(`/context/ses_old1/sections/${first.replace(/-.*/, "-0000000000")}`)).status).toBe(409);
    expect((await route("/context/ses_old1/other")).status).toBe(404);
  });

  test("never reaches past the selected session's office", async () => {
    const foreign = await route("/context/ses_old1", sessionScenario(office, {}, [], undefined, "/elsewhere"));

    expect(foreign.status).toBe(404);
    expect(foreign.paths).toEqual(["/api/session/ses_old1"]);
  });
});