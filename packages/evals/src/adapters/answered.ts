import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answeredBy, loggedModels, sideModels, transcriptModels } from "../core/builds.ts";
import { object } from "../core/parse.ts";
import { providerOf } from "../core/quota.ts";
import { claudePluginKey } from "./pricing.ts";

// Isolated homes record which model answered. OpenCode keeps only the one requested.
const answeredHook = String.raw`
import {Plugin} from "@opencode/plugin";
import {appendFileSync} from "node:fs";
export default Plugin.define({id:"eval-answered",async setup(ctx){
 const log=process.env.HOME+"/answered-models";
 // An existing log tells the runner that answers will follow.
 appendFileSync(log,"",{mode:0o600});
 function save(text,kind,sessionID){
 let model;
 for(const line of text.split("\n")){
 const raw=line.startsWith("data:")?line.slice(5):line;
 try{const v=JSON.parse(raw);model=v.response?.model??v.message?.model??v.model??model;}catch{}
 }
 if(typeof model==="string"&&model.length<200)appendFileSync(log,JSON.stringify({model,kind,sessionID})+"\n");
 }
 for(const providerID of PROVIDERS){
 await ctx.session.hook("http.response",async (event)=>{
 try{
 if(!event.response.ok)return;
 void event.response.clone().text().then((text)=>save(text,event.kind,event.sessionID)).catch(()=>{});
 }catch{}
 },{providerID});
 await ctx.session.hook("experimental.ws.receive",async (event)=>{
 if(typeof event.frame==="string"&&/"type"\s*:\s*"response\.(completed|incomplete|failed)"/.test(event.frame))try{save(event.frame,event.kind,event.sessionID);}catch{}
 },{providerID});
 }
}});
`;
export function installAnsweredHook(dir: string, providers: Array<string>) {
  if (!providers.length) {
    return;
  }
  const folder = join(dir, "plugins", "eval-answered");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "index.js"),
    answeredHook.replace("PROVIDERS", JSON.stringify(providers)),
  );
}

// OpenCode stores which Claude transcript belongs to each of its sessions.
export function claudeSession(home: string, session: string) {
  const db = new Database(join(home, "opencode.db"), { readonly: true });
  try {
    const row = db
      .query<{ value: string }, [string]>("SELECT value FROM kv WHERE key=?")
      .get(`${claudePluginKey}:sessions/${session}`);
    return row ? object(JSON.parse(row.value)).claudeSessionID : undefined;
  } catch {
    // Interrupted logins may leave the transcript mapping unavailable.
    return undefined;
  } finally {
    db.close();
  }
}
/** Reads which model answered, for one session or a whole home. Failing to is never an error. */
export function readAnswered(home: string, model: string, session?: string) {
  const claude = providerOf(model) === "claude-agent";
  try {
    if (!claude) {
      const log = readFileSync(join(home, "answered-models"), "utf8");
      const { responses, auxiliary } = loggedModels(log, session);
      return answeredBy(model, responses, "provider-response", auxiliary);
    }
    const projects = join(home, ".claude/projects");
    const id = session === undefined ? "" : claudeSession(home, session);
    if (typeof id === "string") {
      const lines = [...new Bun.Glob("**/*.jsonl").scanSync({ cwd: projects })]
        .filter((path) => path.includes(id))
        .map((path) => readFileSync(join(projects, path), "utf8"));
      const responses = transcriptModels(lines.join("\n"));
      const state = join(home, ".claude.json");
      const side =
        session === undefined && existsSync(state)
          ? sideModels(readFileSync(state, "utf8"), responses)
          : null;
      return answeredBy(model, responses, "claude-transcript", side);
    }
  } catch {
    // The home is gone, or the provider left no record.
  }
  return answeredBy(model, [], "provider-response");
}
/** A server is still running when its judge finishes, so its last lines can arrive late. */
export async function awaitAnswered(home: string, model: string, session: string) {
  const expected = ["answered-models", ".claude/projects"].some((p) => existsSync(join(home, p)));
  let found = readAnswered(home, model, session);
  for (let tries = 0; expected && found.status === "unknown" && tries < 10; tries++) {
    await Bun.sleep(100);
    found = readAnswered(home, model, session);
  }
  return found;
}
