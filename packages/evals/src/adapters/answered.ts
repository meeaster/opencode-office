import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Isolated builds record which model answered. OpenCode keeps only the one requested.
const answeredHook = String.raw`
import {Plugin} from "@opencode/plugin";
import {appendFileSync} from "node:fs";
export default Plugin.define({id:"eval-answered",async setup(ctx){
 const providerID=PROVIDER;
 function save(text,kind){
 let model;
 for(const line of text.split("\n")){
 const raw=line.startsWith("data:")?line.slice(5):line;
 try{const v=JSON.parse(raw);model=v.response?.model??v.message?.model??v.model??model;}catch{}
 }
 if(typeof model==="string"&&model.length<200)appendFileSync(process.env.HOME+"/answered-models",JSON.stringify({model,kind})+"\n",{mode:0o600});
 }
 await ctx.session.hook("http.response",async (event)=>{
 if(!event.response.ok)return;
 void event.response.clone().text().then((text)=>save(text,event.kind),()=>{});
 },{providerID});
 await ctx.session.hook("experimental.ws.receive",async (event)=>{
 if(typeof event.frame==="string"&&/"type"\s*:\s*"response\.(completed|incomplete|failed)"/.test(event.frame))save(event.frame,event.kind);
 },{providerID});
}});
`;
export function installAnsweredHook(dir: string, provider: string) {
  const folder = join(dir, "plugins", "eval-answered");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "index.js"),
    answeredHook.replace("PROVIDER", JSON.stringify(provider)),
  );
}
