import { test, expect } from "bun:test";
import {
  mkdirSync,
  symlinkSync,
  mkdtempSync,
  rmSync,
  chmodSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomic, store, listRuns } from "../src/adapters/store.ts";
import { startEvalServer } from "../src/adapters/server.ts";
import { parseSpec, id } from "../src/core/parse.ts";
import { caseRevision, sha256 } from "../src/core/identity.ts";
import { answerKeyVersion } from "../src/core/blind.ts";
import { serveFixture } from "./judge-server.fixture.ts";
import { seedPrices, recordUsage } from "./prices.fixture.ts";
import { fixtureCli } from "./cli.fixture.ts";

test("dev refuses replay, keeps both draws private and rejects a mistyped replacement baseline", async () => {
  const officeDir = mkdtempSync(join(tmpdir(), "reference-")),
    root = join(officeDir, "evals"),
    bin = join(officeDir, "fake");
  const dir = join(root, "references/demo"),
    webDir = join(root, "web");
  const server = startEvalServer({ officeDir, webDir, port: 0 });
  try {
    const target = "a".repeat(40),
      source = { base: "prior", target },
      repo = "example";
    const spec = parseSpec({
      questions: [],
      cells: [],
      eval: "demo",
      timeout: 10,
      reps: 1,
      cases: [
        {
          id: "bug",
          prompt: "review",
          source,
          workspace: [{ repo, ref: target }],
          expect: { kind: "defects", defects: [{ id: "x", description: "bug" }] },
        },
      ],
      variants: ["new", "none"].map((skill) => ({
        id: skill,
        axes: { skill },
        model: "local/model",
        environment: { kind: "personal" },
      })),
    });
    const task = spec.cases[0],
      keyFile = "evals/definitions/demo/cases/bug.yaml",
      keyFileSha256 = sha256(JSON.stringify(task));
    atomic(join(officeDir, keyFile), JSON.stringify(task));
    for (const v of spec.variants) {
      atomic(join(root, "variants", v.id + ".yaml"), JSON.stringify(v));
    }
    atomic(join(root, "panels/p.yaml"), "id: p\njudges: [{id: j, model: local/judge}]");
    atomic(
      join(root, "questions/q.md"),
      "---\n" +
        JSON.stringify({
          id: "q",
          title: "Which?",
          purpose: "guard",
          area: "review",
          decision: "keep or revert",
          selector: { eval: "demo", cases: "all", variants: ["new", "none"], panel: "p" },
          compare: { by: "skill" },
          measures: ["score"],
          settle: {
            minCases: 2,
            minReps: 1,
            criteria: [{ id: "c", text: "keep", kind: "retain", arm: "new", against: "none" }],
          },
        }) +
        "\n---\nBackground",
    );
    seedPrices(root, "demo", ["local/model"], ["local/judge"]);
    const original = store(root, id("original"));
    original.create(spec);
    const trial = "bug__new__rep-1",
      artifact = "evals/runs/original/" + original.artifact(trial, "output", "first");
    const common = {
      schemaVersion: 1,
      status: "verified",
      split: "dev",
      case: "bug",
      provenance: {
        ...source,
        repo,
        caseFile: keyFile,
        caseFileSha256: keyFileSha256,
        draftVersion: answerKeyVersion(task.expect),
      },
    };
    const baseReview = { artifact, artifactSha256: sha256("first") };
    const families = '{"bug":"example"}';
    atomic(join(dir, "families.json"), families);
    const assign = (side: string) =>
      atomic(
        join(dir, "splits.json"),
        JSON.stringify({ familiesSha256: sha256(families), assignments: { example: side } }),
      );
    assign("dev");
    atomic(
      join(dir, "dev/source-labels.jsonl"),
      JSON.stringify({
        ...common,
        identity: {
          ...baseReview,
          run: "original",
          trial,
          caseRevisionAtRun: caseRevision(task),
          keyFile,
          keyFileSha256,
        },
        keyed: [{ id: "x", status: "present" }],
        acceptable: [],
        claims: [],
        falseAlarm: false,
      }),
    );
    const patch = "dev/reviews/long.patch",
      output = "dev/reviews/long.output";
    atomic(join(dir, patch), "edit");
    atomic(join(dir, output), "first with padding");
    atomic(
      join(dir, "dev/decoys.jsonl"),
      JSON.stringify({
        ...common,
        kind: "padding",
        id: "long",
        baseReview,
        editPatch: patch,
        editPatchSha256: sha256("edit"),
        artifact: output,
        artifactSha256: sha256("first with padding"),
        label: { keyed: { x: "present" }, acceptable: {}, falseAlarm: false },
        pair: { objectiveDelta: "none", preference: "none" },
      }),
    );
    atomic(join(dir, "holdout/source-labels.jsonl"), "unreadable");
    atomic(
      bin,
      `#!/usr/bin/env bun
${serveFixture}
process.argv.push("ses_fixture");
${recordUsage}
const prompt=await Bun.stdin.text();
if(require("node:fs").existsSync(${JSON.stringify(join(officeDir, "quota"))})){console.error("HTTP 402 private detail");process.exit(1);}
if(/source-labels|baseReview|__rep-|holdout|dev\\/reviews/.test(prompt))process.exit(1);
const text=JSON.stringify(prompt.startsWith("Evaluate")?[{label:"Candidate A",score:7,reason:"ok",defects:[{id:"x",found:false}],falseAlarms:[]}]:{winner:"A",summary:"prefer A",differences:[]});
console.log(JSON.stringify({type:"text",sessionID:"ses_fixture",part:{text}}));`,
    );
    chmodSync(bin, 0o700);
    const cli = (...args: Array<string>) =>
      fixtureCli(
        [
          process.execPath,
          "--no-env-file",
          "--config=/dev/null",
          join(import.meta.dir, "../src/cli.ts"),
          ...args,
        ],
        {
          cwd: officeDir,
          env: {
            HOME: officeDir,
            PATH: process.env.PATH,
            OFFICE_DIR: officeDir,
            OFFICE_EVALS_OPENCODE_BIN: bin,
          },
        },
      );
    const get = async (path: string) => (await fetch(new URL("/api/" + path, server.url))).text();
    const before = await get("questions/q");
    expect(JSON.parse(before)).toMatchObject({ question: { id: "q" } });
    const args = ["reference", "demo", "--panel", "p", "--budget", "1"];
    assign("holdout");
    expect(cli(...args, "--dry-run").stderr.toString()).toContain("split or case mismatch");
    assign("dev");
    expect(cli(...args, "--plan", "wrong").exitCode).toBe(6);
    expect(existsSync(join(dir, "results"))).toBe(false);
    const plan =
      /Plan ID: ([a-f0-9]{64})/.exec(cli(...args, "--dry-run").stderr.toString())?.[1] ?? "";
    const live = cli(...args, "--plan", plan);
    expect(live.exitCode, live.stderr.toString()).toBe(0);
    expect(cli(...args, "--plan", plan).exitCode).toBe(6);
    expect(cli(...args, "--pass", "repeat", "--plan", plan).exitCode).toBe(6);
    expect(readdirSync(join(dir, "results/dev/runs"))).toHaveLength(1);
    const jobs = JSON.parse(await get("jobs"));
    expect(jobs.recent[0]).toMatchObject({
      kind: "reference",
      state: "completed",
      votes: { done: 6 },
    });
    const [run] = readdirSync(join(dir, "results/dev/runs"));
    expect(jobs.recent[0]).toMatchObject({ planId: null, runIds: [] });
    expect(JSON.stringify(jobs)).not.toMatch(/sessionId|serverId|rootId|parentId/);
    expect(JSON.stringify(jobs)).not.toContain(run);
    const selectBaseline = (key: string, date: string, result: string) => {
      const path = join(officeDir, "header.json");
      atomic(
        path,
        JSON.stringify({
          id: key,
          date,
          scope: "Review",
          manifest: { branch: "main", commit: "123abcd" },
          participants: ["auditor", "checker", "challenger"].map((role) => ({
            id: role,
            role,
            model: `example/${role}#high`,
            tokens: 1,
            usd: 0,
          })),
          baseline: { eval: "demo", run: result, proseCatches: [] },
        }),
      );
      return cli("audits", "create", key, "--input", path);
    };
    expect(selectBaseline("first", "2026-01-01", run).exitCode).toBe(0);
    const baseline = await get("judge-baseline");
    expect(baseline).not.toContain(run);
    expect(JSON.parse(baseline)).toMatchObject({
      judges: [{ model: "local/judge", invalid: { errors: 0, n: 6 } }],
    });
    expect(selectBaseline("later", "2026-01-02", "typo").stderr.toString()).toContain(
      "Invalid development baseline",
    );
    expect(await get("judge-baseline")).toBe(baseline);
    expect(existsSync(join(root, "audits/later.json"))).toBe(false);
    const pairs = store(join(dir, "results/dev"), id(run)).pairs();
    expect(pairs).toHaveLength(2);
    expect(pairs[0].unblind.A).toBe(pairs[1].unblind.B);
    const report = cli("reference-report", "demo", "--result", run);
    expect(report.exitCode, report.stderr.toString()).toBe(0);
    expect(JSON.parse(report.stdout.toString()).splits[0].judges[0]).toMatchObject({
      keyedMisses: { errors: 4, n: 4 },
      paddingPreference: { errors: 2, n: 2 },
      invalid: { errors: 0, n: 6 },
      time: { n: 6 },
      cost: { n: 6 },
    });
    expect(await get("questions/q")).toBe(before);
    expect(listRuns(root)).toEqual([id("original"), id("prices")]);
    expect(existsSync(join(dir, "consultations"))).toBe(false);
    expect(cli(...args, "--dry-run", "--split", "holdout").exitCode).toBe(1);
    expect(readdirSync(join(dir, "consultations"))).toHaveLength(1);
    atomic(join(officeDir, "quota"), "stop");
    const stopped = cli(...args, "--pass", "repeat");
    expect(stopped.exitCode, stopped.stderr.toString()).toBe(3);
    const held = cli(...args, "--dry-run");
    expect(held.exitCode).toBe(3);
    expect(JSON.parse(held.stdout.toString()).requests).toBe(0);
    expect(await get("questions/q")).toBe(before);
  } finally {
    await server.stop(true);
    rmSync(officeDir, { recursive: true, force: true });
  }
});

test("dev rejects holdout process references and symlink escapes before planning", () => {
  const office = mkdtempSync(join(tmpdir(), "reference-path-"));
  try {
    const root = join(office, "evals");
    const privateFile = "references/demo/holdout/marker";
    atomic(join(root, privateFile), "private");
    const safe = join(root, "process-references");
    mkdirSync(safe);
    symlinkSync(join(root, privateFile), join(safe, "escape"));
    for (const path of [privateFile, "process-references/escape"]) {
      atomic(
        join(root, "panels/p.yaml"),
        JSON.stringify({
          id: "p",
          processReference: path,
          judges: [{ id: "j", model: "local/judge" }],
        }),
      );
      const result = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          "--config=/dev/null",
          join(import.meta.dir, "../src/cli.ts"),
          "reference",
          "demo",
          "--panel",
          "p",
          "--dry-run",
        ],
        { cwd: office, env: { OFFICE_DIR: office, HOME: office, PATH: process.env.PATH } },
      );
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain("inside evals/process-references/");
    }
  } finally {
    rmSync(office, { recursive: true, force: true });
  }
});
