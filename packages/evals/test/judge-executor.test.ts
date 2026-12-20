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
 emit("session.usage.updated",data);emit("session.step.ended",data);writer.close();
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
      metrics: { reportedCost: 0.17, partial: true, tokens: { input: 42, output: 5 } },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
