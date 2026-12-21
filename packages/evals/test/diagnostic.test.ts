import { afterEach, expect, test } from "bun:test";
import { copyFileSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { diagnosticSource } from "../src/adapters/diagnostic.ts";
import { questionDetails } from "../src/adapters/questions.ts";
import { startEvalServer } from "../src/adapters/server.ts";
import { id } from "../src/core/parse.ts";
import type { Diagnostic } from "../src/core/diagnostic.ts";
import { diagnosticFixture } from "./diagnostic.fixture.ts";

const offices: Array<string> = [];
afterEach(() => {
  for (const office of offices.splice(0)) {
    rmSync(office, { recursive: true, force: true });
  }
});

function fixture() {
  const data = diagnosticFixture();
  offices.push(data.office);
  const { config, snapshot, root } = data;
  function read(value = JSON.stringify(config)) {
    return questionDetails(root, id(config.question), undefined, diagnosticSource(value)?.read)[0]
      .diagnostic;
  }
  function vote(key: string) {
    const dir = join(snapshot, "runs/saved/pairs");
    const file = readdirSync(dir)
      .map((f) => join(dir, f))
      .find((f) => readFileSync(f, "utf8").includes(`"voteId": "${key}"`));
    if (!file) {
      throw Error("Missing fixture vote");
    }
    return file;
  }
  return { ...data, read, vote };
}

function change(file: string, before: string, after: string) {
  const source = readFileSync(file, "utf8");
  expect(source).toContain(before);
  writeFileSync(file, source.replace(before, after));
}

test("only the mapped detail gets filtered supporting evidence; official reports stay identical", async () => {
  const { office, root, config, vote, snapshot } = fixture();
  const q = readFileSync(join(root, "questions/best.md"), "utf8");
  writeFileSync(join(root, "questions/other.md"), q.replace("id: best", "id: other"));
  change(
    vote("ab-first"),
    "Both reviews identify the boundary.",
    `Same ${snapshot}/hidden.txt token=secret-value sk-abcdefghijk`,
  );
  const off = startEvalServer({ officeDir: office, port: 0, diagnostic: "" });
  const on = startEvalServer({ officeDir: office, port: 0, diagnostic: JSON.stringify(config) });
  async function get(server: typeof on, route: string) {
    const response = await fetch(new URL("/api/" + route, server.url));
    expect(response.status).toBe(200);
    return response.text();
  }
  try {
    for (const route of ["questions", "questions/other", "runs", "runs/saved", "models", "audit"]) {
      expect(await get(on, route)).toEqual(await get(off, route));
    }
    const baseline = await get(off, "questions/best?diagnostic=extra");
    expect(baseline).not.toContain('"diagnostic"');
    expect((await fetch(new URL("/api/questions/extra", on.url))).status).toBe(404);
    const { diagnostic, ...official }: { diagnostic: Diagnostic } = JSON.parse(
      await get(on, "questions/best?officeDir=/missing"),
    );
    expect(official).toEqual(JSON.parse(baseline));
    expect(diagnostic.status).toBe("ready");
    if (diagnostic.status !== "ready") {
      return;
    }
    expect(diagnostic).toMatchObject({ extra: 5, reused: 1, matched: 6 });
    expect(diagnostic.asOf).toBeGreaterThan(0);
    expect(diagnostic.rankings).toHaveLength(2);
    const relations = diagnostic.judges.flatMap((j) => j.relations);
    expect(relations.filter((r) => r.preferred === "none")).toHaveLength(2);
    expect(relations.filter((r) => r.listwise?.choice === "none")).toHaveLength(2);
    const reused = relations.filter((r) => "officialVote" in r);
    expect(reused).toHaveLength(1);
    expect(reused[0]).not.toHaveProperty("reason");
    expect(JSON.stringify(diagnostic)).toContain("Same [path]");
    expect(JSON.stringify(diagnostic)).not.toMatch(
      /hidden\.txt|secret-value|sk-abcdefghijk|private|unblind|packetDigest|voteId|confidence|verdict|sessionId|prompt/i,
    );
    expect(() =>
      startEvalServer({
        officeDir: office,
        port: 0,
        webDir: snapshot,
        diagnostic: JSON.stringify(config),
      }),
    ).toThrow("overlaps");
  } finally {
    await on.stop(true);
    await off.stop(true);
  }
});

test("snapshot stays fixed until restart; current work is checked again even with a warm cache", () => {
  const { root, snapshot, config, read } = fixture();
  const cache = new Map();
  const source = diagnosticSource(JSON.stringify(config));
  const detail = () => questionDetails(root, id("best"), cache, source?.read)[0];
  expect(detail().diagnostic?.status).toBe("ready");
  rmSync(snapshot, { recursive: true });
  expect(detail().diagnostic?.status).toBe("ready");
  expect(read()).toEqual({ status: "unavailable" });
  const folder = join(root, "runs/saved/artifacts");
  writeFileSync(join(folder, readdirSync(folder)[0]), "different work");
  expect(detail().diagnostic).toEqual({ status: "unavailable" });
  expect(detail().verdict).toEqual(questionDetails(root, id("best"))[0].verdict);
  expect(read("bad JSON")).toBeUndefined();
  expect(read(JSON.stringify({ ...config, officeDir: "relative" }))).toBeUndefined();
});

test("incompatible questions, panels, work, damaged rankings or ambiguous ballots fail closed", () => {
  const { snapshot, root, read, vote } = fixture();
  const edits = [
    ["questions/extra.md", "minShare: 0.7", "minShare: 0.8"],
    ["questions/extra.md", "judgePolicy: all", "judgePolicy: cross-family"],
    ["questions/best.md", "minCases: 1", "minCases: 2"],
    ["panels/peers.yaml", "gpt-example#high", "gpt-example#low"],
    ["definitions/demo/cases/units.yaml", "Private task prompt", "Another task"],
    ["variants/a.yaml", "gpt-alpha", "gpt-other"],
  ];
  for (const [path, before, after] of edits) {
    const file = join(snapshot, path);
    change(file, before, after);
    expect(read()).toEqual({ status: "unavailable" });
    change(file, after, before);
  }
  const reused = vote("ab-second");
  change(reused, "Both reviews", "One review");
  expect(read()).toEqual({ status: "unavailable" });
  change(reused, "One review", "Both reviews");
  const duplicate = join(snapshot, "runs/saved/pairs/duplicate.json");
  copyFileSync(vote("ab-first"), duplicate);
  expect(read()).toEqual({ status: "unavailable" });
  change(duplicate, "ab-first", "new-id");
  expect(read()).toEqual({ status: "unavailable" });
  rmSync(duplicate);
  const earlier = join(root, "runs/saved/pairs/earlier.json");
  copyFileSync(reused, earlier);
  change(earlier, "ab-second", "earlier");
  writeFileSync(
    earlier,
    readFileSync(earlier, "utf8").replace(/"createdAt": \d+/, '"createdAt": 1'),
  );
  expect(read()).toEqual({ status: "unavailable" });
  rmSync(earlier);
  expect(read()?.status).toBe("ready");
  const dir = join(snapshot, "runs/saved/listwise");
  writeFileSync(join(dir, readdirSync(dir)[0]), "invalid");
  expect(read()).toEqual({ status: "unavailable" });
});

test("a different draw cannot share a ranking; tool use removes a preference, never invents a tie", () => {
  const { vote, read } = fixture();
  const file = vote("ab-first");
  change(file, '"draw": 1', '"draw": 2');
  expect(read()).toMatchObject({ status: "ready", extra: 5, matched: 3, reused: 1 });
  change(file, '"toolCalls": 0', '"toolCalls": 1');
  expect(read()).toMatchObject({ status: "ready", extra: 4, matched: 3, reused: 1 });
});
