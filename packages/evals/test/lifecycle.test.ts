import { claimPlan } from "../src/adapters/approval.ts";
import { startFixture } from "./cli.fixture.ts";
import { jobOutcome } from "../src/core/jobs.ts";
import { pendingCells } from "../src/core/matrix.ts";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { listJobs, store, listRuns, files } from "../src/adapters/store.ts";
import { id } from "../src/core/parse.ts";
import { sweepOrphans, temporaryRoot } from "../src/adapters/lifecycle.ts";
import { seedPrices, recordUsage } from "./prices.fixture.ts";

test("sweep deletes only marked orphaned homes and servers", () => {
  const base = mkdtempSync(join(tmpdir(), "sweep-"));
  try {
    const live = temporaryRoot("home", base);
    const roots = [temporaryRoot("home", base), temporaryRoot("server", base)];
    for (const dir of roots) {
      writeFileSync(
        join(dir, ".owner-pid"),
        dir === roots[0] ? "2147483647:0" : `${process.pid}:0`,
      );
    }
    const old = temporaryRoot("workspace", base);
    writeFileSync(join(old, ".owner-pid"), "2147483647");
    const untouched = mkdtempSync(join(base, "eval-home-"));
    sweepOrphans(base);
    expect(existsSync(old)).toBe(false);
    expect(roots.map((dir) => existsSync(dir))).toEqual([false, false]);
    expect(existsSync(live) && existsSync(untouched)).toBe(true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test.each(["review", "judge"])(
  "signals drain %s usage before deleting private roots",
  async (kind) => {
    const office = mkdtempSync(join(tmpdir(), "interrupt-")),
      root = join(office, "evals"),
      bin = join(office, "fixture");
    const started = Promise.withResolvers<string>();
    const gate = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        started.resolve(await req.text());
        return new Response("ok");
      },
    });
    const ready = `await fetch("${gate.url}",{method:"POST",body:process.env.HOME})`;
    try {
      seedPrices(root, "demo", ["fixture/review"], ["fixture/judge", "fixture/queued"]);
      const prior = store(root, id("prices"));
      writeFileSync(prior.path("output"), "Review");
      mkdirSync(join(root, "definitions/demo/cases"), { recursive: true });
      mkdirSync(join(root, "variants"));
      writeFileSync(
        join(root, "definitions/demo/cases/example.yaml"),
        "id: example\nprompt: Example",
      );
      writeFileSync(
        join(root, "variants/a.yaml"),
        "id: a\nmodel: fixture/review\nenvironment: {kind: minimal, skills: [], instructions: [], mcps: [], projectConfig: disable}",
      );
      writeFileSync(
        bin,
        `#!/usr/bin/env bun
if(process.argv[2]==="run"){
 await Bun.stdin.text();
 process.argv.push("ses_review");
 process.on("SIGINT",()=>{${recordUsage} process.exit(0)});
 console.log(JSON.stringify({type:"step_finish",sessionID:"ses_review"}));
 ${ready};
 setInterval(()=>{},1000);
}else{
 let writer;
 function emit(type,data){writer.enqueue("data: "+JSON.stringify({type,data})+"\\n\\n");}
 const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
 const path=new URL(req.url).pathname;
 if(path==="/api/event")return new Response(new ReadableStream({start(c){writer=c;emit("server.connected",{});}}),{headers:{"content-type":"text/event-stream"}});
 if(path==="/api/session")return Response.json({data:{id:"ses_judge"}});
 if(path.endsWith("/interrupt")){
 process.argv.push("ses_judge");
 ${recordUsage}
 }else{${ready}}
 return Response.json({});
 }});
 console.log("server listening on "+server.url);
}`,
        { mode: 0o700 },
      );
      const args =
        kind === "review"
          ? ["run", "demo", "--variants", "a"]
          : ["grade", "prices", "--judges", "fixture/judge,fixture/queued", "--seed", "2"];
      const child = startFixture(
        [
          process.execPath,
          "--no-env-file",
          "--config=/dev/null",
          join(import.meta.dir, "../src/cli.ts"),
          ...args,
          "--budget",
          "1",
        ],
        {
          cwd: office,
          env: {
            PATH: process.env.PATH,
            HOME: office,
            OFFICE_DIR: office,
            OFFICE_EVALS_OPENCODE_BIN: bin,
            OFFICE_EVALS_PROVIDER_FIXTURE_CONCURRENCY: "1",
          },
          stderr: "pipe",
        },
      );
      try {
        const home = await Promise.race([
          started.promise,
          child.exited.then(async () => {
            throw Error(await new Response(child.stderr).text());
          }),
        ]);
        const dir = kind === "review" ? home : join(home, "..");
        expect(readFileSync(join(dir, ".owner-pid"), "utf8").split(":")[0]).toBe(String(child.pid));
        child.kill(kind === "review" ? "SIGTERM" : "SIGINT");
        expect(await child.exited).toBe(130);
        expect(existsSync(dir)).toBe(false);
        if (kind === "review") {
          const s = store(
            root,
            listRuns(root).find((r) => r !== "prices")!,
          );
          const [trial] = s.trials();
          expect(pendingCells(s.spec(), [trial], {})).toHaveLength(1);
          s.saveTrial({ ...trial, outcome: { status: "timed_out", wallMs: 1 } }, []);
          const [record] = files(s.path("review-attempts"), ".json");
          expect(
            JSON.parse(readFileSync(s.path("review-attempts/" + record), "utf8")),
          ).toMatchObject({
            outcome: { reason: "interrupted", metrics: { tokens: { input: 1 } } },
          });
        } else {
          expect(prior.attempts()).toMatchObject([
            { status: "interrupted" },
            { status: "interrupted" },
          ]);
        }
        expect(listJobs(root).recent[0]).toMatchObject({
          state: "cancelled",
          spentUsd: 0.01,
          sessions: [
            { sessionId: `ses_${kind}`, metrics: { tokens: { input: 1 }, partial: true } },
          ],
        });
      } finally {
        if (child.exitCode === null) {
          child.kill();
        }
        await child.exited;
      }
    } finally {
      await gate.stop(true);
      rmSync(office, { recursive: true, force: true });
    }
  },
);

test("a killed job cannot leave the OpenCode process running", async () => {
  const connected = Promise.withResolvers<void>(),
    closed = Promise.withResolvers<void>();
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open() {
        connected.resolve();
      },
      data() {},
      close() {
        closed.resolve();
      },
    },
  });
  const script = `await Bun.connect({hostname:"127.0.0.1",port:${listener.port},socket:{data(){}}});setInterval(()=>{},1000);`;
  const owner = Bun.spawn([
    process.execPath,
    "--no-env-file",
    "--config=/dev/null",
    "-e",
    `import {execute} from ${JSON.stringify(join(import.meta.dir, "../src/adapters/process.ts"))};
 await execute(process.execPath,["-e",${JSON.stringify(script)}],process.cwd(),process.env,30);`,
  ]);
  try {
    await Promise.race([
      connected.promise,
      owner.exited.then(() => {
        throw Error("child did not connect");
      }),
    ]);
    owner.kill("SIGKILL");
    await owner.exited;
    await closed.promise;
  } finally {
    listener.stop(true);
    if (owner.exitCode === null) {
      owner.kill("SIGKILL");
    }
  }
});

test("a planned hold outranks failed judges and other stops in any order", () => {
  const planned = ["Missing required judge for demo", "quota_exhausted: held", "budget_stopped"];
  const mixed = { planned, code: 1, failures: 1, live: true, cancelled: false, quota: [] };
  expect(jobOutcome(mixed)).toEqual({
    code: 3,
    state: "quota_stopped",
    reason: "quota_exhausted: held",
  });
  planned.reverse();
  expect(jobOutcome(mixed).code).toBe(3);
  expect(jobOutcome({ ...mixed, cancelled: true }).code).toBe(130);
});

test("run claims reclaim dead and reused PIDs without stealing a live owner's lock", () => {
  const root = mkdtempSync(join(tmpdir(), "claim-"));
  try {
    const lock = join(root, "runs/.locks/demo.lock"),
      runs = new Set(["demo"]);
    const first = "a".repeat(64),
      second = "b".repeat(64);
    for (const owner of ["2147483647:0", `${process.pid}:0`]) {
      mkdirSync(lock, { recursive: true });
      writeFileSync(join(lock, `${owner}:${first}`), "");
      using _current = claimPlan(root, second, runs);
      expect(() => claimPlan(root, first, new Set(["other", "demo"]))).toThrow(
        `Run demo already running under plan ${second}`,
      );
      using _other = claimPlan(root, first, new Set(["other"]));
    }
    expect(existsSync(lock)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
