import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { judgeExecutor } from "../src/adapters/judge-executor.ts";
import { id } from "../src/core/parse.ts";
import type { Snapshot } from "../src/adapters/session-db.ts";

test("real server isolates concurrent tool-free judges, attributes usage and drains failures before cleanup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "judge-fixture-"));
  const starts = join(dir, "starts"),
    command = join(dir, "server");
  const requests: Array<string> = [];
  const held = Promise.withResolvers<void>();
  let waiting = 0;
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const raw = await request.text();
      const packet = JSON.parse(raw);
      if (packet.tools?.length) {
        return new Response("tools exposed", { status: 400 });
      }
      const names = raw.match(/marker-[a-z]+/g) ?? [];
      requests.push(names.join(","));
      const name = names[0];
      if (name === "marker-fail") {
        return new Response("fixture failure", { status: 400 });
      }
      if (name === "marker-hold") {
        if (++waiting === 2) {
          held.resolve();
        }
        await new Promise<void>((resolve) => {
          request.signal.addEventListener("abort", () => resolve());
        });
        return new Response("");
      }
      const count = name === "marker-first" ? 100 : 200;
      const chunks = [{ role: "assistant", content: name }, {}].map(
        (delta, i) =>
          "data: " +
          JSON.stringify({
            id: "fixture",
            created: 0,
            model: "demo",
            object: "chat.completion.chunk",
            choices: [{ delta, index: 0, finish_reason: i ? "stop" : null }],
            usage: i
              ? { prompt_tokens: count, completion_tokens: 7, total_tokens: count + 7 }
              : undefined,
          }) +
          "\n\n",
      );
      return new Response(chunks.join("") + "data: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  try {
    const config = {
      name: "Fixture",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: provider.url + "v1", apiKey: "fixture" },
      models: { demo: { name: "Fixture", limit: { context: 64_000, output: 8000 } } },
    };
    writeFileSync(
      command,
      `#!/usr/bin/env bun
 const path=process.env.OPENCODE_CONFIG_DIR+"/opencode.json";
 const cfg=await Bun.file(path).json();
 await Bun.write(path,JSON.stringify({...cfg,providers:{fixture:${JSON.stringify(config)}}}));
 const child=Bun.spawn(["opencode",...process.argv.slice(2)],{stdout:"inherit",stderr:"inherit",env:{...process.env,OPENCODE_DISABLE_MODELS_FETCH:"1",OPENCODE_DISABLE_AUTOUPDATE:"1"}});
 require("node:fs").appendFileSync(${JSON.stringify(starts)},JSON.stringify([child.pid,process.env.HOME])+"\\n");
 process.exit(await child.exited);
`,
      { mode: 0o700 },
    );
    const roots = () =>
      readFileSync(starts, "utf8")
        .trim()
        .split("\n")
        .map((line): [number, string] => {
          const [pid, home] = JSON.parse(line);
          if (typeof pid !== "number" || typeof home !== "string") {
            throw Error("Invalid fixture");
          }
          return [pid, home];
        });
    const observed: Array<Snapshot> = [];
    {
      await using executor = judgeExecutor(dir, { rate: () => {}, quota: () => {} }, command);
      const run = (name: string) =>
        executor.run({
          judge: { model: "fixture/demo", id: id("test") },
          prompt: "marker-" + name,
          seconds: 3,
          observe: (s) => observed.push(s),
        });
      const results = await Promise.all([run("first"), run("fail"), run("second")]);
      expect(results.map((r) => r.status)).toEqual(["completed", "failed", "completed"]);
      expect(results.map((r) => r.metrics.tokens.input)).toEqual([100, 0, 200]);
      expect(requests.sort()).toEqual(["marker-fail", "marker-first", "marker-second"]);
      expect(roots()).toHaveLength(1);
      const db = new Database(join(roots()[0][1], "opencode.db"), { readonly: true });
      try {
        expect(db.query("select distinct title from session_v2").all()).toEqual([
          { title: "Judge" },
        ]);
      } finally {
        db.close();
      }
      expect(new Set(results.map((r) => r.sessionId)).size).toBe(3);
      expect(observed.some((o) => o.firstTokenAt && o.sessions[0].status === "running")).toBe(true);
      const pending = Promise.all([run("hold"), run("hold")]);
      await Promise.race([held.promise, pending]);
      process.kill(roots()[0][0], "SIGKILL");
      const crashed = await pending;
      expect(crashed.map((r) => r.status)).toEqual(["interrupted", "interrupted"]);
      expect(crashed.every((r) => r.metrics.partial)).toBe(true);
      expect(observed.filter((o) => o.sessions[0].statusReason === "interrupted")).toHaveLength(2);
    }
    expect(roots().every(([, home]) => !existsSync(home))).toBe(true);
  } finally {
    await provider.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("losing the stream keeps billed usage even before database projection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "judge-crash-"));
  const command = join(dir, "server");
  try {
    writeFileSync(
      command,
      `#!/usr/bin/env bun
 let writer;
 function emit(type,data){writer.enqueue("data: "+JSON.stringify({type,data})+"\\n\\n");}
 const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch(req){
 const path=new URL(req.url).pathname;
 if(path==="/api/event")return new Response(new ReadableStream({start(c){writer=c;emit("server.connected",{});}}),{headers:{"content-type":"text/event-stream"}});
 if(path==="/api/session")return Response.json({data:{id:"ses_billed"}});
 const data={sessionID:"ses_billed",cost:0.17,tokens:{input:42,output:5,reasoning:1,cache:{read:0,write:0}}};
 emit("session.usage.updated",data);emit("session.step.ended",data);writer.close();
 return Response.json({});
 }});
 console.log("server listening on "+server.url);`,
      { mode: 0o700 },
    );
    await using executor = judgeExecutor(dir, { rate: () => {}, quota: () => {} }, command);
    const result = await executor.run({
      judge: { id: id("local"), model: "fixture/demo" },
      prompt: "local",
      seconds: 2,
    });
    expect(result).toMatchObject({
      status: "interrupted",
      metrics: { reportedCost: 0.17, partial: true, tokens: { input: 42, output: 5 } },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
