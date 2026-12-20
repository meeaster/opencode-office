import { protect } from "../src/adapters/redaction.ts";
import { judgeUsage } from "../src/adapters/session-db.ts";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { judgeExecutor } from "../src/adapters/judge-executor.ts";
import { id } from "../src/core/parse.ts";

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
 writer.enqueue("data: bad-json\\n\\n");
 emit("session.retry.scheduled",{sessionID:data.sessionID,error:{status:429}});
 const early={...data,cost:0.02,tokens:{...data.tokens,input:4}};
 const db=new (require("bun:sqlite").Database)(process.env.HOME+"/opencode.db");
 db.exec("PRAGMA journal_mode=WAL;CREATE TABLE session_v2(id,parent_id);CREATE TABLE session_message(id,session_id,type,data);CREATE TABLE session_part(message_id,type,data);INSERT INTO session_v2 VALUES('ses_billed',NULL)");
 db.run("INSERT INTO session_message VALUES('m','ses_billed','assistant',?)",[JSON.stringify(early)]);
 db.run("INSERT INTO session_part VALUES('m','tool',?)",[JSON.stringify({name:"read",state:{status:"completed"}})]);
 emit("session.usage.updated",data);emit("session.step.ended",early);writer.close();
 return Response.json({});
 }});
 console.log("server listening on "+server.url);`,
      { mode: 0o700 },
    );
    const signals: Array<string> = [];
    await using executor = judgeExecutor(
      dir,
      { rate: () => signals.push("rate"), quota: () => signals.push("quota") },
      command,
    );
    const result = await executor.run({
      judge: { id: id("local"), model: "fixture/demo" },
      prompt: "local",
      seconds: 2,
    });
    expect(signals).toEqual(["rate"]);
    expect(result).toMatchObject({
      status: "interrupted",
      metrics: {
        toolCalls: 1,
        reportedCost: 0.17,
        partial: true,
        tokens: { input: 42, output: 5 },
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("step usage adds without double-counting cumulative updates", () => {
  const stream = judgeUsage("s", { providerID: "fixture", id: "m" });
  const tokens = { input: 11, output: 1, reasoning: 0, cache: { read: 0, write: 0 } };
  stream.update("session.step.ended", tokens, 0.1, "first");
  stream.update("session.step.ended", tokens, 0.1, "first");
  stream.update("session.usage.updated", tokens, 0.1);
  stream.update("session.step.ended", tokens, 0.1);
  expect(stream.snapshot("running", 2).metrics).toMatchObject({
    tokens: { input: 22 },
    reportedCost: 0.2,
  });
});

test("a credential registered after session creation never reaches the prompt endpoint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "late-auth-")),
    command = join(dir, "server"),
    sent = join(dir, "sent");
  try {
    writeFileSync(
      command,
      `#!/usr/bin/env bun
 const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
 const path=new URL(req.url).pathname;
 if(path==="/api/event")return new Response(new ReadableStream({start(c){c.enqueue("data: "+JSON.stringify({type:"server.connected",data:{}})+"\\n\\n");}}),{headers:{"content-type":"text/event-stream"}});
 if(path==="/api/session")return Response.json({data:{id:"ses_new"}});
 if(path.endsWith("/prompt"))await Bun.write(${JSON.stringify(sent)},"sent");
 return Response.json({});
 }});
 console.log("server listening on "+server.url);`,
      { mode: 0o700 },
    );
    await using executor = judgeExecutor(dir, { quota: () => {}, rate: () => {} }, command);
    const marker = crypto.randomUUID();
    expect(
      executor.run({
        judge: { id: id("local"), model: "fixture/demo" },
        prompt: marker,
        seconds: 1,
        observe: () => protect(marker),
      }),
    ).rejects.toThrow("credential");
    expect(await Bun.file(sent).exists()).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
