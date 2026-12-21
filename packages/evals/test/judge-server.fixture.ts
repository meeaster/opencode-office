// Reuse CLI fixture scripts as deterministic session responders. Production
// transport is exercised separately against a loopback provider.
export const serveFixture = `if(process.argv[2]==="serve"){
 const {Database}=await import("bun:sqlite");
 const sessions=new Map();
 let stream;
 function emit(type,data){stream.enqueue("data: "+JSON.stringify({type,data})+"\\n\\n");}
 const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
 const path=new URL(req.url).pathname;
 if(path==="/api/event")return new Response(new ReadableStream({start(c){stream=c;emit("server.connected",{});}}),{headers:{"content-type":"text/event-stream"}});
 const {model,title,text}=await req.json();
 if(path==="/api/session"){
 if(title!=="Judge")return new Response("",{status:400});
 const id="ses_"+crypto.randomUUID();sessions.set(id,model);return Response.json({data:{id}});
 }
 if(path.endsWith("/interrupt"))return Response.json({});
 const sessionID=path.split("/")[3],ref=sessions.get(sessionID);
 const dbPath=process.env.HOME+"/"+sessionID+".db";
 const child=Bun.spawn([process.argv[1],"run","--standalone","--model",ref.providerID+"/"+ref.id],{env:{...process.env,OPENCODE_DB:dbPath},stdin:new Blob([text]),stdout:"pipe",stderr:"pipe"});
 const [code,out,err]=await Promise.all([child.exited,child.stdout.text(),child.stderr.text()]);
 // What the answering-model hook writes in a real server.
 require("node:fs").appendFileSync(process.env.HOME+"/answered-models",JSON.stringify({model:"fixture-answer",kind:"primary",sessionID})+"\\n");
 emit("session.step.started",{sessionID});
 if(await Bun.file(dbPath).exists()){
 const db=new Database(dbPath);
 for(const row of db.query("select data from session_message").all())emit("session.step.ended",{sessionID,...JSON.parse(row.data)});
 db.close();
 }
 if(code)emit("session.execution.failed",{sessionID,error:{status:err.includes("402")?402:400}});
 else{
 const reply=JSON.parse(out);
 emit("session.text.ended",{sessionID,text:reply.part.text});
 emit("session.execution.succeeded",{sessionID});
 }
 return Response.json({});
 }});
 console.log("server listening on "+server.url);
 await new Promise(()=>{});
}`;
