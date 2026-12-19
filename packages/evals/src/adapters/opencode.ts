import { object } from "../core/parse.ts";
import { Database } from "bun:sqlite";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import type { Environment, Variant, TrialOutcome } from "../core/types.ts";
import { execute } from "./process.ts";
import { metrics } from "./session-db.ts";

const data = join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "opencode");
const config = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
const hostDb = process.env.OPENCODE_DB || join(data, "opencode.db");
type Minimal = Extract<Environment, { kind: "minimal" }>;

function resources(office: string, e: Minimal) {
  const dirs = [
    process.env.OPENCODE_CONFIG_DIR,
    join(office, ".opencode"),
    process.env.OFFICE_STATE && join(process.env.OFFICE_STATE, "opencode-config"),
    config,
  ].filter((p): p is string => !!p);
  const skills = e.skills.map((name) => {
    if (name.startsWith("/")) {
      const file = readFileSync(name, "utf8");
      if (!file.trim()) {
        throw Error(`Empty skill ${name}`);
      }
      return { name: basename(dirname(name)), file };
    }
    const source = [join(office, "skills"), ...dirs.map((d) => join(d, "skills"))]
      .map((p) => join(p, name))
      .find((p) => existsSync(join(p, "SKILL.md")));
    if (!source) {
      throw Error(`Missing skill ${name}`);
    }
    return { source, name };
  });
  const instructions = e.instructions.map((file) => readFileSync(join(office, file), "utf8"));
  const servers = Object.fromEntries(
    e.mcps.map((name) => {
      for (const path of dirs.flatMap((dir) =>
        ["opencode.jsonc", "opencode.json"].map((name) => join(dir, name)),
      )) {
        if (!existsSync(path)) {
          continue;
        }
        const settings = object(Bun.JSONC.parse(readFileSync(path, "utf8")));
        if (!settings.mcp) {
          continue;
        }
        const mcp = object(settings.mcp);
        const entry = object(mcp.servers ?? mcp)[name];
        if (entry && typeof entry === "object") {
          return [name, entry];
        }
      }
      throw Error(`Missing MCP ${name}`);
    }),
  );
  return { skills, instructions, servers };
}
export function validateEnvironment(office: string, e: Environment) {
  if (e.kind === "minimal") {
    resources(office, e);
  }
}

// OpenCode imports auth.json on first database creation. Never copy the host's history or whole auth file.
function providerAuth(provider: string) {
  if (existsSync(hostDb)) {
    const db = new Database(hostDb, { readonly: true });
    try {
      if (db.query("SELECT 1 FROM sqlite_master WHERE name='credential'").get()) {
        const row = db
          .query<{ value: string }, [string]>(
            "SELECT value FROM credential WHERE integration_id=? ORDER BY active DESC,time_created DESC LIMIT 1",
          )
          .get(provider);
        if (row) {
          const v = object(JSON.parse(row.value));
          const metadata = object(v.metadata ?? {});
          if (v.type === "key") {
            return { type: "api", key: v.key, metadata: v.metadata };
          }
          if (v.type === "oauth") {
            return {
              type: "oauth",
              access: v.access,
              refresh: v.refresh,
              expires: v.expires,
              accountId: metadata.accountID,
              enterpriseUrl: metadata.enterpriseUrl,
            };
          }
          throw Error(`Unsupported credential for ${provider}`);
        }
      }
    } finally {
      db.close();
    }
  }
  for (const dir of [data, config]) {
    const file = join(dir, "auth.json");
    if (existsSync(file)) {
      return object(JSON.parse(readFileSync(file, "utf8")))[provider];
    }
  }
}
function isolated(home: string, office: string, e: Minimal, provider: string): NodeJS.ProcessEnv {
  const dir = join(home, "config/opencode");
  const { skills, instructions, servers } = resources(office, e);
  mkdirSync(dir, { recursive: true });
  for (const skill of skills) {
    const target = join(dir, "skills", skill.name);
    if (skill.file !== undefined) {
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, "SKILL.md"), skill.file);
    } else {
      cpSync(skill.source, target, { recursive: true, dereference: true });
    }
  }
  const files = instructions.map((body, i) => {
    const file = join(dir, `instruction-${i}.md`);
    writeFileSync(file, body);
    return file;
  });
  writeFileSync(
    join(dir, "opencode.json"),
    JSON.stringify({ instructions: files, mcp: { servers } }),
    { mode: 0o600 },
  );
  // OpenCode Go and Zen share the console integration and device login.
  const integration = provider === "opencode-go" ? "opencode" : provider;
  let auth;
  try {
    auth = providerAuth(integration);
  } catch {
    throw Error(`Could not provision credentials for ${provider}`);
  }
  if (auth) {
    mkdirSync(join(home, "data/opencode"), { recursive: true });
    writeFileSync(join(home, "data/opencode/auth.json"), JSON.stringify({ [integration]: auth }), {
      mode: 0o600,
    });
  }
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
    OPENCODE_CLAUDE_PATH: process.env.OPENCODE_CLAUDE_PATH,
    LANG: process.env.LANG,
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    OPENCODE_CONFIG_DIR: dir,
    OPENCODE_DB: join(home, "opencode.db"),
  };
  if (e.projectConfig === "disable") {
    env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
  }
  return env;
}
export async function invoke(
  office: string,
  cwd: string,
  v: Variant,
  prompt: string,
  seconds: number,
) {
  const e = v.environment;
  const home = e.kind === "minimal" ? mkdtempSync("/tmp/opencode/eval-home-") : undefined;
  try {
    const env =
      home && e.kind === "minimal" ? isolated(home, office, e, v.model.split("/")[0]) : process.env;
    const command = home ? process.env.OFFICE_EVALS_OPENCODE_BIN || "opencode" : "opencode";
    const args = [
      "run",
      "--format",
      "json",
      "--archived",
      "--model",
      v.model,
      ...(v.agent ? ["--agent", v.agent] : []),
      ...(home ? ["--standalone"] : []),
    ];
    const result = await execute(command, args, cwd, env, seconds, prompt);
    let sessionId: string | undefined,
      error = "",
      output = "";
    for (const line of result.stdout.split("\n")) {
      if (!line.trim()) {
        continue;
      }
      try {
        const event = object(JSON.parse(line));
        if (typeof event.sessionID === "string") {
          sessionId ||= event.sessionID;
        }
        if (event.type === "text") {
          const part = object(event.part);
          if (typeof part.text === "string") {
            output += part.text.replaceAll(cwd, "[workspace]");
          }
        }
        if (event.type === "error") {
          const message = object(event.error ?? {}).message;
          error = typeof message === "string" ? message : "OpenCode error";
        }
      } catch {
        error = "Invalid OpenCode JSON stream";
      }
    }
    const { wallMs, exitCode } = result;
    if (result.timedOut) {
      return { status: "timed_out" as const, sessionId, output, wallMs };
    }
    if (exitCode !== 0 || !sessionId || error) {
      return {
        status: "failed" as const,
        wallMs,
        exitCode,
        stderrTail: (
          result.stderr +
          "\n" +
          (error || (!sessionId ? "Missing session ID" : ""))
        ).slice(-4096),
      };
    }
    return {
      status: "completed" as const,
      sessionId,
      wallMs,
      output,
      metrics: metrics(env.OPENCODE_DB || hostDb, sessionId),
    };
  } finally {
    if (home) {
      rmSync(home, { recursive: true, force: true });
    }
  }
}
export function capture(
  result: Awaited<ReturnType<typeof invoke>>,
  save: (data: string) => string,
): TrialOutcome {
  if (result.status === "failed") {
    return result;
  }
  if (result.status === "timed_out") {
    return {
      status: result.status,
      sessionId: result.sessionId,
      wallMs: result.wallMs,
      partialOutputPath: result.output ? save(result.output) : undefined,
    };
  }
  const { output, ...outcome } = result;
  return { ...outcome, outputPath: save(output) };
}
