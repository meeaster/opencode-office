import { protect } from "./redaction.ts";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostDb } from "./pricing.ts";
import { atomic, files } from "./store.ts";
import { object } from "../core/parse.ts";
import type { WindowReading } from "../core/room.ts";

export function goWindows(body: unknown, observedAt: number) {
  const usage = object(object(body).usage);
  return (["rolling", "weekly", "monthly"] as const).flatMap((name): Array<WindowReading> => {
    if (!usage[name]) {
      return [];
    }
    const v = object(usage[name]);
    const resetsAt = typeof v.resetsAt === "string" ? Date.parse(v.resetsAt) : Number.NaN;
    if (typeof v.percent !== "number" || v.percent < 0 || v.percent > 100) {
      return [];
    }
    return [
      {
        provider: "opencode-go",
        window: name === "rolling" ? "5h" : name,
        usedPercent: v.status === "rate-limited" ? 100 : v.percent,
        resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
        observedAt,
        source: "go.usage",
      },
    ];
  });
}
export async function readGo() {
  try {
    const db = new Database(hostDb, { readonly: true });
    let row;
    try {
      row = db
        .query<{ value: string }, []>(
          `SELECT value FROM credential WHERE integration_id='opencode' ORDER BY active DESC,time_created DESC LIMIT 1`,
        )
        .get();
    } finally {
      db.close();
    }
    if (!row) {
      return [];
    }
    const auth = object(JSON.parse(row.value)),
      org = object(auth.metadata ?? {}).orgID;
    const token = auth.type === "oauth" ? auth.access : auth.key;
    if (typeof token !== "string" || !token) {
      return [];
    }
    protect(token);
    const headers = new Headers({ Authorization: "Bearer " + token });
    if (typeof org === "string") {
      headers.set("x-opencode-org-id", org);
    }
    const response = await fetch("https://opencode.ai/inference/go/v1/usage", {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    return response.ok ? goWindows(await response.json(), Date.now()) : [];
  } catch {
    return [];
  }
}
export function claudeWindows(path: string, session: string): Array<WindowReading> {
  try {
    const db = new Database(path, { readonly: true });
    try {
      const records = db
        .query<{ value: string; at: number }, [string]>(
          `SELECT coalesce(json_extract(data,'$.native.rateLimit'),json_extract(data,'$.native."claude-agent".rateLimit')) value,time_updated at FROM session_message WHERE session_id IN (SELECT id FROM session_v2 WHERE id=?1 OR parent_id=?1) AND type='assistant' AND value IS NOT NULL ORDER BY time_updated DESC`,
        )
        .all(session);
      const readings: Array<WindowReading> = [];
      for (const row of records) {
        const info = object(JSON.parse(row.value)),
          windows = object(info.unifiedWindows ?? {});
        for (const name of ["five_hour", "seven_day"]) {
          const window = name === "five_hour" ? "5h" : "weekly";
          if (readings.some((w) => w.window === window)) {
            continue;
          }
          const v = object(windows[name] ?? {});
          const used =
            info.status === "rejected" && info.rateLimitType === name ? 1 : v.utilization;
          const reset = v.resetsAt ?? (info.rateLimitType === name ? info.resetsAt : null);
          if (typeof used === "number" && used >= 0 && used <= 1) {
            readings.push({
              provider: "claude-agent",
              window,
              usedPercent: Math.round(used * 10_000) / 100,
              resetsAt: typeof reset === "number" ? reset * 1000 : null,
              observedAt: row.at,
              source: "native.rateLimit",
            });
          }
        }
      }
      return readings;
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

// Isolated OpenCode process. Only persist numeric fields from provider events.
export const hook = String.raw`
import {Plugin} from "@opencode/plugin";
import {appendFileSync} from "node:fs";
export default Plugin.define({id:"eval-room",async setup(ctx){
 function capture(source,used,minutes,reset){
 if(used==null||!Number.isFinite(+used)||+used<0||+used>100||![300,10080].includes(+minutes))return;
 appendFileSync(process.env.HOME+"/codex-room", JSON.stringify({source,usedPercent:+used,window:+minutes===300?"5h":"weekly",resetsAt:Number.isFinite(+reset)&&+reset>0?+reset*1000:null,observedAt:Date.now()})+"\n",{mode:0o600});
 }
 await ctx.session.hook("http.response",async ({response})=>{
 try{for(const k of ["primary","secondary"]){
 const field=name=>response.headers.get("x-codex-"+k+"-"+name);
 capture("x-codex",field("used-percent"),field("window-minutes"),field("reset-at"));
 }}catch{}
 },{providerID:"openai"});
 await ctx.session.hook("experimental.ws.receive",async ({frame})=>{
 try{if(!frame.includes("codex.rate_limits"))return;
 const v=JSON.parse(frame);
 if(v.type!=="codex.rate_limits")return;
 for(const k of ["primary","secondary"]){
 const w=v.rate_limits?.[k]??v.rate_limit?.[k];
 if(w)capture("codex.rate_limits",w.used_percent,w.window_minutes,w.reset_at??w.resets_at);
 }}catch{}
 },{providerID:"openai"});
}});
`;
export function installHook(dir: string) {
  const folder = join(dir, "plugins", "eval-room");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "index.js"), hook);
}
export function parseWindow(value: unknown): WindowReading {
  const { provider, window, usedPercent, resetsAt, observedAt, source } = object(value);
  if (
    (provider !== "opencode-go" && provider !== "claude-agent" && provider !== "openai") ||
    (window !== "5h" && window !== "weekly" && window !== "monthly") ||
    typeof usedPercent !== "number" ||
    usedPercent < 0 ||
    usedPercent > 100 ||
    (resetsAt !== null && typeof resetsAt !== "number") ||
    typeof observedAt !== "number" ||
    (source !== "x-codex" &&
      source !== "codex.rate_limits" &&
      source !== "native.rateLimit" &&
      source !== "go.usage")
  ) {
    throw Error("Invalid window");
  }
  return { provider, window, usedPercent, resetsAt, observedAt, source };
}
export function captureWindows(
  office: string,
  provider: string,
  home: string | undefined,
  path: string,
  session?: string,
) {
  try {
    const rows =
      provider === "claude-agent" && session
        ? claudeWindows(path, session)
        : provider === "openai" && home
          ? readFileSync(join(home, "codex-room"), "utf8")
              .trim()
              .split("\n")
              .map((line) => parseWindow({ ...object(JSON.parse(line)), provider }))
          : [];
    const prior = savedSignals(join(office, "evals"));
    for (const row of rows) {
      if (
        prior.some(
          (p) =>
            p.provider === row.provider &&
            p.window === row.window &&
            p.observedAt >= row.observedAt,
        )
      ) {
        continue;
      }
      prior.push(row);
      atomic(
        join(office, "evals/runs/.signals", row.provider + "-" + row.window + ".json"),
        JSON.stringify(row),
      );
    }
  } catch {
    return;
  }
}
export function savedSignals(root: string) {
  const dir = join(root, "runs/.signals");
  return files(dir, ".json").map((name) =>
    parseWindow(JSON.parse(readFileSync(join(dir, name), "utf8"))),
  );
}
