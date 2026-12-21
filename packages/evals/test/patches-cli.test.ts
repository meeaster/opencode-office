import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clumsy, good, patchOffice, reply, shownPatch } from "./patches.fixture.ts";
import { serveFixture } from "./judge-server.fixture.ts";

// Names give each judge its family; the provider is a script on this machine.
const judges = ["peer/gpt-judge#medium", "peer/claude-judge#medium"];
function fixture() {
  const o = patchOffice();
  o.write(
    "evals/panels/pair.yaml",
    JSON.stringify({ id: "pair", judges: judges.map((model, i) => ({ id: "j" + i, model })) }),
  );
  for (const [variant, files] of [
    ["terra", good],
    ["opus", clumsy],
  ] as const) {
    o.build({ variant, files });
  }
  const bin = join(o.office, "scripted"),
    mode = join(o.office, "mode"),
    log = join(o.office, "prompts");
  writeFileSync(mode, "valid");
  writeFileSync(
    bin,
    `#!/usr/bin/env bun
${serveFixture}
import {Database} from "bun:sqlite";
import {appendFileSync, readFileSync} from "node:fs";
${shownPatch.toString()}
${reply.toString()}
const prompt=await Bun.stdin.text();
appendFileSync(${JSON.stringify(log)},JSON.stringify(prompt)+"\\n");
const db=new Database(process.env.OPENCODE_DB);
db.run("create table session_message(data)");
db.run("insert into session_message values (?)",[JSON.stringify({cost:0.01,tokens:{input:10,output:3,reasoning:0,cache:{read:0,write:0}}})]);
db.close();
const mode=readFileSync(${JSON.stringify(mode)},"utf8");
if(mode==="quota"){console.error("402");process.exit(1)}
console.log(JSON.stringify({part:{text:mode==="valid"?reply(prompt,/commands\\/shout/):mode}}));`,
    { mode: 0o700 },
  );
  const cli = (...args: Array<string>) => {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--config=/dev/null",
        join(import.meta.dir, "../src/cli.ts"),
        ...args,
      ],
      {
        cwd: o.office,
        env: {
          HOME: o.office,
          OFFICE_DIR: o.office,
          OFFICE_EVALS_OPENCODE_BIN: bin,
          PATH: process.env.PATH,
        },
      },
    );
    return {
      code: child.exitCode,
      stdout: child.stdout.toString(),
      stderr: child.stderr.toString(),
    };
  };
  const compare = (...args: Array<string>) =>
    cli(
      ..."grade --patches --question best-builder --case shout --bootstrap-usd 0.1".split(" "),
      ...args,
    );
  const preview = (...args: Array<string>) => {
    const p = compare("--budget", "1", "--dry-run", ...args);
    expect(p.stderr).toContain("Plan ID:");
    const data: {
      requests: Array<{ key: string; judge: string }>;
      notRequested: { failedBefore: Array<{ key: string }>; ineligibleBuilds: Array<object> };
      stops: Array<string>;
    } = JSON.parse(p.stdout);
    return { ...data, plan: /Plan ID: ([a-f0-9]{64})/.exec(p.stderr)?.[1] ?? "" };
  };
  const requests = () =>
    existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0;
  return { o, cli, compare, preview, requests, mode, [Symbol.dispose]: () => o[Symbol.dispose]() };
}

test("a previewed comparison runs once under its plan, and the answer reads from saved files", () => {
  using f = fixture();
  const first = f.preview();
  expect(first.requests.map((r) => r.judge)).toEqual(judges);
  expect(f.requests()).toBe(0);
  expect(f.compare("--budget", "1").code).toBe(6);
  expect(f.compare("--budget", "2", "--plan", first.plan).code).toBe(6);
  const live = f.compare("--budget", "1", "--plan", first.plan);
  expect(live).toMatchObject({ code: 0 });
  expect(live.stdout).toContain("Recorded 1 patch vote");
  expect(f.requests()).toBe(2);
  expect(f.preview().requests).toEqual([]);
  // Work already on record invalidates the plan that produced it.
  expect(f.compare("--budget", "1", "--plan", first.plan).code).toBe(6);
  expect(f.requests()).toBe(2);
  const answer = f.cli("questions", "best-builder").stdout;
  expect(answer).toContain("Too early · leaning Terra 6.1 · medium");
  expect(answer).toContain("Unverified claim by");
  expect(
    JSON.parse(f.cli("report", "1797800000000-builds", "--format", "json").stdout).costs.judge.usd,
  ).toBeCloseTo(0.02);
});

test("budget, quota and earlier failures each stop new requests", () => {
  using f = fixture();
  const tight = f.preview("--budget", "0.15");
  expect(tight.requests).toEqual([]);
  expect(tight.stops.join()).toContain("budget_stopped");
  writeFileSync(f.mode, "not a verdict");
  expect(f.compare("--budget", "1", "--plan", f.preview().plan).code).toBe(1);
  expect(f.requests()).toBe(2);
  const failed = f.preview();
  expect(failed.requests).toEqual([]);
  expect(failed.notRequested.failedBefore).toHaveLength(2);
  const [{ key }] = failed.notRequested.failedBefore;
  const named = f.preview("--only-keys", key);
  expect(named.requests.map((r) => r.key)).toEqual([key]);
  writeFileSync(f.mode, "quota");
  expect(f.compare("--only-keys", key, "--budget", "1", "--plan", named.plan).code).toBe(3);
  const held = f.preview("--only-keys", key);
  expect(held.requests).toEqual([]);
  expect(held.stops.join()).toContain("quota_exhausted: peer");
  expect(f.compare("--dry-run", "--budget", "1", "--only-keys", "unknown").code).toBe(6);
});

test("checks that changed after the preview retire the plan, and review commands refuse builds", () => {
  using f = fixture();
  const { plan } = f.preview();
  f.o.write("evals/definitions/features/checks/shout/check.test.ts", "// corrected\n");
  expect(f.preview().notRequested.ineligibleBuilds).toHaveLength(2);
  expect(f.compare("--budget", "1", "--plan", plan).code).toBe(6);
  expect(f.requests()).toBe(0);
  for (const args of [
    ["grade", "--pairwise", "--question", "best-builder", "--dry-run"],
    ["grade", "--listwise", "--question", "best-builder", "--dry-run"],
    ["run", "--question", "best-builder", "--dry-run"],
  ]) {
    expect(f.cli(...args)).toMatchObject({ code: 1 });
    expect(f.cli(...args).stderr).toContain("grade --patches");
  }
});
